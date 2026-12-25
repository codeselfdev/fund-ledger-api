import { randomBytes } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, notFound } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireRoles } from "../../core/security/auth.middleware.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams } from "../../core/validation/validate.js";
import { sendMail } from "../../core/mail/mailer.service.js";
import { landSettings } from "./land.policy.js";
import { byUnitLabel, drawCreateSchema, drawUnits, handoverSchema, unitsCreateSchema, unitUpdateSchema, type DrawEntry } from "./land-extras.policy.js";
import { LandNotice, landNotify } from "./land-notify.js";

/** Units in each share category, the lottery that gives them to buyers, and handover. Mounted inside the land router. */
const router = Router();
type Scope = { tenantId: string; projectId: string };
const day = (value: string) => new Date(`${value}T00:00:00Z`);
const scopeOf = (auth: { tenantId: string; projectId: string }) => ({ tenantId: auth.tenantId, projectId: auth.projectId });

export async function listUnits(scope: Scope) {
  const [units, draws] = await Promise.all([
    prisma.landUnit.findMany({ where: scope, include: { category: { select: { name: true } }, sale: { select: { id: true, buyerName: true, status: true } } } }),
    prisma.landAllocationDraw.findMany({ where: scope, orderBy: { createdAt: "desc" }, include: { category: { select: { name: true } } } })
  ]);
  return {
    units: units.sort(byUnitLabel).map((unit) => ({
      id: unit.id, category_id: unit.categoryId, category_name: unit.category.name, label: unit.label, floor: unit.floor, size_sqft: unit.sizeSqft,
      sale_id: unit.saleId, buyer_name: unit.sale?.buyerName ?? null, draw_id: unit.drawId,
      allocated_at: unit.allocatedAt?.toISOString() ?? null, handed_over_on: unit.handedOverOn?.toISOString().slice(0, 10) ?? null, handover_note: unit.handoverNote
    })),
    draws: draws.map((draw) => {
      const results = draw.results as Array<{ unit_id: string; label: string; sale_id: string }>;
      const entries = draw.entries as { buyers: DrawEntry[] };
      return {
        id: draw.id, category_id: draw.categoryId, category_name: draw.category.name, seed: draw.seed, drawn_at: draw.createdAt.toISOString(),
        undone_at: draw.undoneAt?.toISOString() ?? null, buyers: entries.buyers?.length ?? 0, units: results.length,
        results: results.map((row) => ({ ...row, buyer: entries.buyers?.find((entry) => entry.sale_id === row.sale_id)?.buyer ?? "" }))
      };
    })
  };
}

router.get("/units", asyncHandler(async (req, res) => ok(res, await listUnits(scopeOf(requireProjectContext(req))))));

router.post("/units", requireRoles("admin"), validateBody(unitsCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = unitsCreateSchema.parse(req.body);
  const category = await prisma.landShareCategory.findFirst({ where: { ...scope, id: body.category_id } });
  if (!category) throw notFound("Share category not found");
  const taken = await prisma.landUnit.findMany({ where: { ...scope, label: { in: body.labels, mode: "insensitive" } }, select: { label: true } });
  if (taken.length) throw conflict(`Already used: ${taken.map((row) => row.label).slice(0, 8).join(", ")}`);
  const last = await prisma.landUnit.aggregate({ where: { ...scope, categoryId: category.id }, _max: { sortOrder: true } });
  const start = (last._max.sortOrder ?? 0) + 1;
  await prisma.$transaction(async (tx) => {
    await tx.landUnit.createMany({ data: body.labels.map((label, i) => ({ ...scope, categoryId: category.id, label, floor: body.floor ?? null, sizeSqft: body.size_sqft ?? null, sortOrder: start + i, createdById: auth.userId })) });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.units_added", entityType: "land_share_category", entityId: category.id, after: { labels: body.labels } } });
  });
  return created(res, await listUnits(scope));
}));

router.patch("/units/:id", requireRoles("admin"), validateParams(idParamSchema), validateBody(unitUpdateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = unitUpdateSchema.parse(req.body);
  const unit = await prisma.landUnit.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!unit) throw notFound("Unit not found");
  if (body.label && body.label.toLowerCase() !== unit.label.toLowerCase() && await prisma.landUnit.findFirst({ where: { ...scope, label: { equals: body.label, mode: "insensitive" } } })) throw conflict(`${body.label} is already used`);
  const updated = await prisma.landUnit.update({ where: { id: unit.id }, data: { label: body.label, floor: body.floor, sizeSqft: body.size_sqft } });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.unit_updated", entityType: "land_unit", entityId: unit.id, before: unit, after: updated } });
  return ok(res, await listUnits(scope));
}));

router.delete("/units/:id", requireRoles("admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const unit = await prisma.landUnit.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!unit) throw notFound("Unit not found");
  if (unit.saleId) throw badRequest("This unit is allotted to a buyer. Undo its lottery first.");
  await prisma.landUnit.delete({ where: { id: unit.id } });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.unit_removed", entityType: "land_unit", entityId: unit.id, before: unit } });
  return ok(res, await listUnits(scope));
}));

/** Buyers reached about their units: in the shareholders' project when they are in it, and by email when given. */
async function tellBuyers(scope: Scope, actorUserId: string, sales: Array<{ id: string; buyerName: string; buyerEmail: string | null; fundMemberId: string | null }>, message: (saleId: string) => string | null, type: LandNotice, title: string) {
  const project = await prisma.project.findFirst({ where: { id: scope.projectId }, select: { name: true, landSettings: true } });
  const shareProjectId = landSettings(project?.landSettings).share_project_id;
  for (const sale of sales) {
    const body = message(sale.id);
    if (!body) continue;
    if (shareProjectId && sale.fundMemberId) await landNotify({ tenantId: scope.tenantId, projectId: shareProjectId }, { type, title, body, memberIds: [sale.fundMemberId], actorUserId, entityType: "land_share_sale", entityId: sale.id });
    if (sale.buyerEmail) await sendMail({ to: sale.buyerEmail, subject: `${title} · ${project?.name ?? "your project"}`, text: `Dear ${sale.buyerName},\n\n${body}\n\n${project?.name ?? ""}` }).catch(() => false);
  }
}

/**
 * Runs the lottery for one category: one ticket per share still without a unit, shuffled by a new random seed.
 * The seed and entries are kept, so the result can be checked later.
 */
router.post("/draws", requireRoles("admin"), validateBody(drawCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = drawCreateSchema.parse(req.body);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`land-draw:${body.category_id}`}, 0))::text`;
    const category = await tx.landShareCategory.findFirst({ where: { ...scope, id: body.category_id } });
    if (!category) throw notFound("Share category not found");
    const sales = await tx.landShareSale.findMany({
      where: { ...scope, categoryId: category.id, status: "active" }, orderBy: [{ saleDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      include: { units: { select: { id: true } } }
    });
    const buyers: DrawEntry[] = sales.map((sale) => ({ sale_id: sale.id, buyer: sale.buyerName, tickets: sale.shares - sale.units.length })).filter((entry) => entry.tickets > 0);
    if (!buyers.length) throw badRequest(`Every buyer of ${category.name} already has their units`);
    const free = (await tx.landUnit.findMany({ where: { ...scope, categoryId: category.id, saleId: null } })).sort(byUnitLabel).map((unit) => ({ id: unit.id, label: unit.label }));
    if (!free.length) throw badRequest(`Add the units of ${category.name} first`);
    const seed = randomBytes(16).toString("hex");
    const { results, waiting } = drawUnits({ seed, entries: buyers, units: free });
    const draw = await tx.landAllocationDraw.create({ data: { ...scope, categoryId: category.id, seed, entries: { buyers, units: free } as unknown as Prisma.InputJsonValue, results: results as unknown as Prisma.InputJsonValue, drawnById: auth.userId } });
    const now = new Date();
    for (const row of results) {
      const claimed = await tx.landUnit.updateMany({ where: { id: row.unit_id, saleId: null }, data: { saleId: row.sale_id, drawId: draw.id, allocatedAt: now } });
      if (claimed.count !== 1) throw conflict("Units changed while the lottery ran. Try again.");
    }
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.units_drawn", entityType: "land_allocation_draw", entityId: draw.id, after: { category: category.name, seed, units: results.length, waiting: waiting.length } } });
    return { draw, category, results, waiting, sales };
  }, { isolationLevel: "Serializable", timeout: 20_000 });
  const unitsBySale = new Map<string, string[]>();
  for (const row of result.results) unitsBySale.set(row.sale_id, [...(unitsBySale.get(row.sale_id) ?? []), row.label]);
  await tellBuyers(scope, auth.userId, result.sales, (saleId) => {
    const labels = unitsBySale.get(saleId);
    return labels ? `The lottery for ${result.category.name} gave you ${labels.length === 1 ? "unit" : "units"} ${labels.join(", ")}. Your allotment letter is ready from the project office.` : null;
  }, LandNotice.UnitsAllocated, "Your units are allotted");
  return created(res, { draw_id: result.draw.id, seed: result.draw.seed, allotted: result.results.length, waiting: result.waiting, ...(await listUnits(scope)) });
}));

/** Takes back the latest lottery of a category, while none of its units has been handed over. */
router.post("/draws/:id/undo", requireRoles("admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  await prisma.$transaction(async (tx) => {
    const draw = await tx.landAllocationDraw.findFirst({ where: { ...scope, id: String(req.params.id) } });
    if (!draw) throw notFound("Lottery not found");
    if (draw.undoneAt) throw badRequest("This lottery was already undone");
    const later = await tx.landAllocationDraw.findFirst({ where: { ...scope, categoryId: draw.categoryId, undoneAt: null, createdAt: { gt: draw.createdAt } } });
    if (later) throw badRequest("Undo the later lottery of this category first");
    if (await tx.landUnit.findFirst({ where: { ...scope, drawId: draw.id, handedOverOn: { not: null } } })) throw badRequest("A unit from this lottery was already handed over");
    await tx.landUnit.updateMany({ where: { ...scope, drawId: draw.id }, data: { saleId: null, drawId: null, allocatedAt: null } });
    await tx.landAllocationDraw.update({ where: { id: draw.id }, data: { undoneAt: new Date(), undoneById: auth.userId } });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.units_draw_undone", entityType: "land_allocation_draw", entityId: draw.id } });
  }, { isolationLevel: "Serializable", timeout: 20_000 });
  return ok(res, await listUnits(scope));
}));

/** Records that a buyer took possession of their unit. Saving again corrects the date or note. */
router.post("/units/:id/handover", requireRoles("admin"), validateParams(idParamSchema), validateBody(handoverSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = handoverSchema.parse(req.body);
  const unit = await prisma.landUnit.findFirst({ where: { ...scope, id: String(req.params.id) }, include: { sale: true } });
  if (!unit) throw notFound("Unit not found");
  if (!unit.sale || unit.sale.status !== "active") throw badRequest("Allot this unit to a buyer before handing it over");
  const first = !unit.handedOverOn;
  await prisma.landUnit.update({ where: { id: unit.id }, data: { handedOverOn: day(body.handed_over_on), handoverNote: body.note ?? null } });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.unit_handed_over", entityType: "land_unit", entityId: unit.id, after: { handed_over_on: body.handed_over_on, sale_id: unit.saleId } } });
  if (first) await tellBuyers(scope, auth.userId, [unit.sale], () => `${unit.label} was handed over to you on ${body.handed_over_on}. Your possession letter is ready from the project office.`, LandNotice.UnitHandedOver, "Unit handed over");
  return ok(res, await listUnits(scope));
}));

export { router as landUnitsRouter };
