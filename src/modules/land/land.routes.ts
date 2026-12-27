import { Router } from "express";
import { INVESTOR_LINK_RULE, isLandInvestorOnly } from "./land-investor.js";
import { inviteBuyer, landTransfersRouter } from "./land-transfers.routes.js";
import { landUnitsRouter } from "./land-units.routes.js";
import { landLettersRouter } from "./land-letters.routes.js";
import { LandNotice, landNotify } from "./land-notify.js";
import { Prisma } from "@prisma/client";
import { nanoid } from "nanoid";
import { z } from "zod";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, forbidden, notFound } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireProject, requireRoles } from "../../core/security/auth.middleware.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams, validateQuery } from "../../core/validation/validate.js";
import { writeAudit } from "../../core/audit/audit.service.js";
import { financialTransaction } from "../accounting/transaction.js";
import { createScheduleWithMemberAmounts } from "../schedules/schedule-creation.service.js";
import {
  callCreateSchema, categoryCreateSchema, categoryUpdateSchema, distributionCreateSchema, distributionPreviewSchema, documentCreateSchema, documentQuerySchema,
  LAND_PAYOUT_REFERENCE, landSettings, landSettingsSchema, linkSchema, MAX_MONEY, saleCreateSchema, salePaymentSchema, saleUpdateSchema, SalePlanLabel,
  ShareProjectMode, shareProjectSchema, splitByInvestment, splitContribution, stageCreateSchema, stageUpdateSchema,
  claimDeclineSchema, highestPrice, priceSteps, shareClaimSchema
} from "./land.policy.js";
import {
  assertEntry, assertStage, canRecordIncome, landInvestors, landOverview, listCalls, listCategories, listDistributions, listSales, missingDocuments,
  previewDistribution, releaseBuyerShares, requireLandProject, seedLandExpenseCategoriesIfNone, seedLandStages, syncBuyerToShareProject
} from "./land.service.js";
import { assertPersonCapacity, assertProjectCapacity } from "../../core/subscription/quota.service.js";
import { isOrganizationOwner } from "../../core/security/organization-access.js";
import { normalizedMobile } from "../../core/identity/tenant-accounts.js";
import { seedMemberDocumentTitles } from "../../core/projects/member-document-titles.js";
import { dhakaToday } from "../expenses/expense-input.js";

const router = Router();
// Every member of a land project is an investor: they read the stages, calls, share sales and shareholders,
// and add documents (removing only their own). Money-moving actions stay with the team.
const day = (value: string) => new Date(`${value}T00:00:00Z`);
const scopeOf = (auth: { tenantId: string; projectId: string }) => ({ tenantId: auth.tenantId, projectId: auth.projectId });

router.use(requireProject, requireRoles("any"), asyncHandler(async (req, _res, next) => {
  await requireLandProject(scopeOf(requireProjectContext(req)));
  next();
}));
// Stake transfers and buyer invitations, units and their lottery, and generated letters.
router.use(landTransfersRouter, landUnitsRouter, landLettersRouter);

router.get("/overview", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  await seedLandExpenseCategoriesIfNone(prisma, scopeOf(auth));
  return ok(res, await landOverview(scopeOf(auth), auth));
}));

router.put("/settings", requireRoles("admin"), validateBody(landSettingsSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = landSettingsSchema.parse(req.body);
  const before = await prisma.project.findFirstOrThrow({ where: { id: auth.projectId, tenantId: auth.tenantId }, select: { landSettings: true } });
  // The share project link is set only by its own action, never by saving land details.
  const saved = { ...body, share_project_id: landSettings(before.landSettings).share_project_id };
  await prisma.project.update({ where: { id: auth.projectId }, data: { landSettings: saved as Prisma.InputJsonValue } });
  await writeAudit({ tenantId: auth.tenantId, projectId: auth.projectId, actorUserId: auth.userId, action: "land.settings_updated", entityType: "project", entityId: auth.projectId, before: before.landSettings, after: saved });
  return ok(res, saved);
}));

router.get("/stages", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  return ok(res, (await landOverview(scopeOf(auth), auth)).stages);
}));

router.post("/stages", requireRoles("approver", "admin"), validateBody(stageCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = stageCreateSchema.parse(req.body), scope = scopeOf(auth);
  const last = await prisma.landStage.findFirst({ where: scope, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
  const stage = await prisma.landStage.create({ data: { ...scope, key: `custom_${nanoid(10)}`, title: body.title, budget: body.budget, notes: body.notes, sortOrder: (last?.sortOrder ?? 0) + 10 } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.stage_created", entityType: "land_stage", entityId: stage.id, after: stage });
  return created(res, stage);
}));

router.post("/stages/seed", requireRoles("admin"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  await seedLandStages(prisma, scope);
  return ok(res, await prisma.landStage.findMany({ where: scope, orderBy: { sortOrder: "asc" } }));
}));

router.patch("/stages/:id", requireRoles("approver", "admin"), validateParams(idParamSchema), validateBody(stageUpdateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = stageUpdateSchema.parse(req.body), scope = scopeOf(auth);
  const before = await prisma.landStage.findFirst({ where: { ...scope, id: req.params.id } });
  if (!before) throw notFound("Stage not found");
  const startedOn = body.started_on === undefined ? undefined : body.started_on ? day(body.started_on) : null;
  const completedOn = body.completed_on === undefined ? undefined : body.completed_on ? day(body.completed_on) : null;
  const today = day(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Dhaka" }));
  const stage = await prisma.landStage.update({
    where: { id: before.id },
    data: {
      title: body.title, budget: body.budget, notes: body.notes, sortOrder: body.sort_order, status: body.status,
      // Moving a stage forward records its dates unless they were given.
      startedOn: startedOn !== undefined ? startedOn : body.status === "in_progress" && !before.startedOn ? today : undefined,
      completedOn: completedOn !== undefined ? completedOn : body.status === "done" && !before.completedOn ? today : body.status && body.status !== "done" ? null : undefined
    }
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.stage_updated", entityType: "land_stage", entityId: stage.id, before, after: stage });
  return ok(res, stage);
}));

router.get("/calls", requireRoles("staff", "cashier", "member"), asyncHandler(async (req, res) => {
  return ok(res, await listCalls(scopeOf(requireProjectContext(req))));
}));

router.post("/calls/preview", requireRoles("approver", "admin"), validateBody(callCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = callCreateSchema.parse(req.body);
  return ok(res, await callAmounts(scopeOf(auth), body));
}));

router.post("/calls", requireRoles("approver", "admin"), validateBody(callCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = callCreateSchema.parse(req.body), scope = scopeOf(auth);
  await assertStage(prisma, scope, body.stage_id);
  const amounts = await callAmounts(scope, body);
  const result = await createScheduleWithMemberAmounts({
    ...scope, name: body.name, dueDate: day(body.due_date), status: "active", createdById: auth.userId,
    amounts: amounts.rows.map((row) => ({ memberId: row.member_id, amount: row.amount }))
  }, async (tx, schedule) => {
    await tx.landLink.create({ data: { ...scope, entryType: "schedule", entryId: schedule.id, stageId: body.stage_id ?? null, purpose: "contribution", splitMethod: body.split_method, createdById: auth.userId } });
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.call_created", entityType: "schedule", entityId: result.schedule.id, after: { schedule: result.schedule, split_method: body.split_method, stage_id: body.stage_id ?? null, dues_created: result.duesCreated, auto_applied_total: result.autoAppliedTotal } });
  // Investors hear about a new call in the app and by email.
  await landNotify(scope, { type: LandNotice.CallRaised, roles: ["member"], actorUserId: auth.userId, entityType: "schedule", entityId: result.schedule.id, email: true,
    title: "New investment call", body: `${result.schedule.name}: Tk ${amounts.total.toLocaleString("en-IN")} in all, due ${result.schedule.dueDate.toISOString().slice(0, 10)}. Open the app to see your share and pay.` });
  return created(res, { ...result.schedule, total_amount: amounts.total, dues_created: result.duesCreated, auto_applied_total: result.autoAppliedTotal });
}));

/** Works out each member's amount for a call, the same way for the preview and the real call. */
async function callAmounts(scope: { tenantId: string; projectId: string }, body: z.infer<typeof callCreateSchema>) {
  const members = await prisma.member.findMany({ where: { ...scope, status: "active" }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, shares: true } });
  const nameOf = new Map(members.map((member) => [member.id, member]));
  let rows: Array<{ memberId: string; amount: number }>;
  if (body.split_method === "custom") {
    rows = (body.amounts ?? []).filter((row) => row.amount > 0).map((row) => ({ memberId: row.member_id, amount: row.amount }));
    if (rows.some((row) => !nameOf.has(row.memberId))) throw badRequest("Every member in a call must be an active member of this project");
  } else {
    const eligible = body.split_method === "ownership" ? members.filter((member) => member.shares > 0) : members;
    if (eligible.length === 0) throw badRequest(body.split_method === "ownership" ? "Give investors their stake parts before splitting by stake" : "Add investors before raising a call");
    rows = splitContribution(body.total_amount!, eligible, body.split_method);
  }
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  if (total > MAX_MONEY) throw badRequest("The call total is larger than the supported amount");
  return { total, rows: rows.map((row) => ({ member_id: row.memberId, name: nameOf.get(row.memberId)?.name ?? "", shares: nameOf.get(row.memberId)?.shares ?? 0, amount: row.amount })) };
}

router.put("/links", requireRoles("accountant", "approver", "admin", "member"), validateBody(linkSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = linkSchema.parse(req.body), scope = scopeOf(auth);
  // An investor puts an expense they posted on its stage while it waits for approval; the team tags everything else.
  if (isLandInvestorOnly(auth.roles)) {
    const own = body.entry_type === "expense" && body.purpose === "general"
      && await prisma.expense.findFirst({ where: { ...scope, id: body.entry_id, createdById: auth.userId, status: "pending" }, select: { id: true } });
    if (!own) throw forbidden(INVESTOR_LINK_RULE);
  }
  await assertEntry(prisma, scope, body.entry_type, body.entry_id);
  await assertStage(prisma, scope, body.stage_id);
  const where = { projectId_entryType_entryId: { projectId: auth.projectId, entryType: body.entry_type, entryId: body.entry_id } };
  const before = await prisma.landLink.findUnique({ where });
  if (before && before.tenantId !== auth.tenantId) throw notFound("That transaction was not found in this project");
  // Sale payments and calls keep their purpose; only their stage can move.
  const purpose = before && ["share_sale", "contribution"].includes(before.purpose) ? before.purpose : body.purpose;
  if (!body.stage_id && purpose === "general" && before) {
    await prisma.landLink.delete({ where: { id: before.id } });
    await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.link_removed", entityType: body.entry_type, entityId: body.entry_id, before });
    return ok(res, { entry_type: body.entry_type, entry_id: body.entry_id, stage_id: null, purpose: "general" });
  }
  const link = before
    ? await prisma.landLink.update({ where: { id: before.id }, data: { stageId: body.stage_id, purpose } })
    : await prisma.landLink.create({ data: { ...scope, entryType: body.entry_type, entryId: body.entry_id, stageId: body.stage_id, purpose, createdById: auth.userId } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.link_saved", entityType: body.entry_type, entityId: body.entry_id, before, after: link });
  return ok(res, { entry_type: link.entryType, entry_id: link.entryId, stage_id: link.stageId, purpose: link.purpose });
}));

router.get("/links", requireRoles("staff", "cashier", "member"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const links = await prisma.landLink.findMany({ where: scopeOf(auth) });
  return ok(res, links.map((link) => ({ entry_type: link.entryType, entry_id: link.entryId, stage_id: link.stageId, purpose: link.purpose, sale_id: link.saleId })));
}));

router.get("/share-categories", requireRoles("staff", "cashier", "member"), asyncHandler(async (req, res) => {
  return ok(res, await listCategories(scopeOf(requireProjectContext(req))));
}));

router.post("/share-categories", requireRoles("admin"), validateBody(categoryCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = categoryCreateSchema.parse(req.body), scope = scopeOf(auth);
  if (await prisma.landShareCategory.findFirst({ where: { ...scope, name: { equals: body.name, mode: "insensitive" } } })) throw conflict("A share category with this name already exists");
  const sortOrder = body.sort_order ?? ((await prisma.landShareCategory.aggregate({ where: scope, _max: { sortOrder: true } }))._max.sortOrder ?? 0) + 10;
  const category = await prisma.landShareCategory.create({ data: { ...scope, name: body.name, description: body.description || null, sharesForSale: body.shares_for_sale, askingPrice: body.asking_price, priceSteps: body.price_steps ?? [], sortOrder, createdById: auth.userId } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.share_category_created", entityType: "land_share_category", entityId: category.id, after: category });
  return created(res, (await listCategories(scope)).find((row) => row.id === category.id));
}));

router.patch("/share-categories/:id", requireRoles("admin"), validateParams(idParamSchema), validateBody(categoryUpdateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = categoryUpdateSchema.parse(req.body), scope = scopeOf(auth);
  const before = await prisma.landShareCategory.findFirst({ where: { ...scope, id: req.params.id } });
  if (!before) throw notFound("Share category not found");
  if (body.name && body.name.toLowerCase() !== before.name.toLowerCase() && await prisma.landShareCategory.findFirst({ where: { ...scope, id: { not: before.id }, name: { equals: body.name, mode: "insensitive" } } })) throw conflict("A share category with this name already exists");
  const sold = (await prisma.landShareSale.aggregate({ where: { ...scope, categoryId: before.id, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
  const sharesForSale = body.shares_for_sale ?? before.sharesForSale, askingPrice = body.asking_price ?? before.askingPrice;
  if (sharesForSale < sold) throw badRequest(`${sold} shares in this category are already sold. Shares for sale cannot be less than that.`);
  const steps = body.price_steps ?? priceSteps(before.priceSteps);
  if (sharesForSale * highestPrice(askingPrice, steps) > MAX_MONEY) throw badRequest("Shares times the asking price is larger than the supported amount");
  const category = await prisma.landShareCategory.update({ where: { id: before.id }, data: {
    name: body.name, description: body.description === undefined ? undefined : body.description || null, sharesForSale: body.shares_for_sale, askingPrice: body.asking_price,
    priceSteps: body.price_steps, sortOrder: body.sort_order, isActive: body.is_active
  } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.share_category_updated", entityType: "land_share_category", entityId: category.id, before, after: category });
  return ok(res, (await listCategories(scope)).find((row) => row.id === category.id));
}));

router.get("/sales", requireRoles("staff", "cashier", "member"), asyncHandler(async (req, res) => {
  return ok(res, await listSales(scopeOf(requireProjectContext(req))));
}));

router.get("/sales/:id", requireRoles("staff", "cashier", "member"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const [sale] = await listSales(scopeOf(requireProjectContext(req)), req.params.id);
  if (!sale) throw notFound("Share sale not found");
  return ok(res, sale);
}));

/** Throws unless the category (or the project's equal shares) still has this many shares left to sell. */
async function assertSharesLeft(tx: Prisma.TransactionClient, scope: { tenantId: string; projectId: string }, settings: ReturnType<typeof landSettings>, categoryId: string | null | undefined, shares: number) {
  const openCategories = await tx.landShareCategory.count({ where: { ...scope, isActive: true } });
  if (categoryId) {
    const category = await tx.landShareCategory.findFirst({ where: { ...scope, id: categoryId } });
    if (!category) throw notFound("Share category not found");
    if (!category.isActive) throw badRequest(`${category.name} is closed for sale`);
    const sold = (await tx.landShareSale.aggregate({ where: { ...scope, categoryId: category.id, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
    if (sold + shares > category.sharesForSale) throw badRequest(`Only ${Math.max(0, category.sharesForSale - sold)} ${category.name} shares are left to sell`);
  } else if (openCategories) {
    throw badRequest("Choose a share category for this sale");
  } else if (settings.sale_total_shares) {
    const sold = (await tx.landShareSale.aggregate({ where: { ...scope, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
    if (sold + shares > settings.sale_total_shares) throw badRequest(`Only ${Math.max(0, settings.sale_total_shares - sold)} shares are left to sell`);
  }
}
const lockSales = (tx: Prisma.TransactionClient, projectId: string) => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`land-sale:${projectId}`}, 0))::text`;
const isManager = (roles: string[]) => roles.some((role) => role === "owner" || role === "admin");

router.post("/sales", requireRoles("accountant", "approver", "admin"), validateBody(saleCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = saleCreateSchema.parse(req.body), scope = scopeOf(auth);
  const project = await requireLandProject(scope);
  const settings = landSettings(project.landSettings);
  // An investor can take shares in their own name, free. Only the owner or an admin gives them.
  if (body.investor_member_id && !isManager(auth.roles)) throw forbidden("Only the owner or an admin gives investors shares free");
  const investor = body.investor_member_id ? await prisma.member.findFirst({ where: { ...scope, id: body.investor_member_id, status: "active" } }) : null;
  if (body.investor_member_id && !investor) throw notFound("Investor not found");
  const buyer = investor
    ? { name: investor.name, mobile: investor.mobile as string | null, email: investor.email, address: investor.address }
    : { name: body.buyer_name!, mobile: body.buyer_mobile || null, email: body.buyer_email || null, address: body.buyer_address || null };
  const total = body.shares * body.price_per_share;
  const shareProjectId = await activeShareProjectId(scope.tenantId, settings.share_project_id);
  const buyerMobile = buyer.mobile ? normalizedMobile(buyer.mobile) : null;
  if (shareProjectId && !buyerMobile) throw badRequest("Add the buyer’s mobile number. Buyers join the share project with it.");
  if (shareProjectId && buyerMobile) await assertPersonCapacity(scope.tenantId, { mobile: buyerMobile });
  const plan = investor ? [] : body.plan ?? [{ label: SalePlanLabel.FullPrice, due_date: body.sale_date, amount: total }];
  const sale = await prisma.$transaction(async (tx) => {
    // One sale at a time per project, so two people cannot sell the last shares twice.
    await lockSales(tx, scope.projectId);
    await assertSharesLeft(tx, scope, settings, body.category_id, body.shares);
    const row = await tx.landShareSale.create({ data: {
      ...scope, categoryId: body.category_id ?? null, buyerName: buyer.name, buyerMobile: buyer.mobile, buyerEmail: buyer.email, buyerAddress: buyer.address, investorMemberId: investor?.id ?? null,
      shares: body.shares, pricePerShare: body.price_per_share, totalAmount: total, saleDate: day(body.sale_date), note: body.note ?? (investor ? "Taken free by an investor" : undefined), createdById: auth.userId
    } });
    if (plan.length) await tx.landSaleInstallment.createMany({ data: plan.map((item, index) => ({ ...scope, saleId: row.id, label: item.label, amount: item.amount, dueDate: day(item.due_date), sortOrder: (index + 1) * 10 })) });
    if (shareProjectId) await syncBuyerToShareProject(tx, { tenantId: scope.tenantId, shareProjectId, sale: row });
    return row;
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: investor ? "land.free_shares_given" : "land.sale_created", entityType: "land_share_sale", entityId: sale.id, after: { ...sale, plan } });
  // A buyer with an email gets their sign-in to the shareholders' project straight away.
  if (shareProjectId && sale.buyerEmail && !investor) await inviteBuyer(req, sale.id);
  const [view] = await listSales(scope, sale.id);
  return created(res, view);
}));

/** An investor asks to take shares in their own name, free. It waits for the owner or an admin. */
router.post("/sales/claim", requireRoles("member"), validateBody(shareClaimSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = shareClaimSchema.parse(req.body), scope = scopeOf(auth);
  const own = new Set([auth.memberId, ...(auth.memberIds ?? [])].filter(Boolean) as string[]);
  const memberId = body.member_id ?? auth.memberId;
  if (!memberId || !own.has(memberId)) throw forbidden("You can only ask for shares in your own name");
  const investor = await prisma.member.findFirst({ where: { ...scope, id: memberId, status: "active" } });
  if (!investor) throw notFound("Your investor record was not found");
  const settings = landSettings((await requireLandProject(scope)).landSettings);
  const category = body.category_id ? await prisma.landShareCategory.findFirst({ where: { ...scope, id: body.category_id } }) : null;
  const sale = await prisma.$transaction(async (tx) => {
    await lockSales(tx, scope.projectId);
    await assertSharesLeft(tx, scope, settings, body.category_id, body.shares);
    return tx.landShareSale.create({ data: {
      ...scope, categoryId: body.category_id ?? null, buyerName: investor.name, buyerMobile: investor.mobile, buyerEmail: investor.email, buyerAddress: investor.address, investorMemberId: investor.id,
      shares: body.shares, pricePerShare: 0, totalAmount: 0, saleDate: day(dhakaToday()), status: "requested", note: body.note ?? null, createdById: auth.userId
    } });
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.free_shares_requested", entityType: "land_share_sale", entityId: sale.id, after: sale });
  await landNotify(scope, { type: LandNotice.ShareClaimRequested, roles: ["owner", "admin"], actorUserId: auth.userId, entityType: "land_share_sale", entityId: sale.id, email: true,
    title: "An investor asks for shares", body: `${investor.name} asks to take ${body.shares} ${category ? `${category.name} ` : ""}${body.shares === 1 ? "share" : "shares"} in their own name, free. Approve or decline it in Share sales.` });
  const [view] = await listSales(scope, sale.id);
  return created(res, view);
}));

/** The owner or an admin approves a free-share request: the shares are taken, as long as enough are left. */
router.post("/sales/:id/approve-claim", requireRoles("admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const settings = landSettings((await requireLandProject(scope)).landSettings);
  const shareProjectId = await activeShareProjectId(scope.tenantId, settings.share_project_id);
  const sale = await prisma.$transaction(async (tx) => {
    await lockSales(tx, scope.projectId);
    const claim = await tx.landShareSale.findFirst({ where: { ...scope, id: String(req.params.id) } });
    if (!claim) throw notFound("Request not found");
    if (claim.status !== "requested") throw badRequest("This request was already decided");
    await assertSharesLeft(tx, scope, settings, claim.categoryId, claim.shares);
    const row = await tx.landShareSale.update({ where: { id: claim.id }, data: { status: "active", saleDate: day(dhakaToday()) } });
    if (shareProjectId && normalizedMobile(row.buyerMobile)) await syncBuyerToShareProject(tx, { tenantId: scope.tenantId, shareProjectId, sale: row });
    return row;
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.free_shares_approved", entityType: "land_share_sale", entityId: sale.id, after: sale });
  if (sale.investorMemberId) await landNotify(scope, { type: LandNotice.ShareClaimApproved, memberIds: [sale.investorMemberId], actorUserId: auth.userId, entityType: "land_share_sale", entityId: sale.id, email: true,
    title: "Your shares are yours", body: `${sale.shares} ${sale.shares === 1 ? "share is" : "shares are"} now in your name, free. ${shareProjectId ? "You are in the shareholders' project too." : ""}`.trim() });
  const [view] = await listSales(scope, sale.id);
  return ok(res, view);
}));

/** The owner or an admin declines a request with a reason; the investor who asked may withdraw it. */
router.post("/sales/:id/decline-claim", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const claim = await prisma.landShareSale.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!claim || claim.status !== "requested") throw badRequest("Only a waiting request can be declined or withdrawn");
  const manager = isManager(auth.roles), mine = claim.createdById === auth.userId;
  if (!manager && !mine) throw forbidden("Only the owner, an admin or the investor who asked can do this");
  const reason = manager && !mine ? claimDeclineSchema.parse(req.body ?? {}).reason : null;
  const note = reason ? `Declined: ${reason}` : "Withdrawn by the investor";
  await prisma.landShareSale.update({ where: { id: claim.id }, data: { status: "cancelled", note: note.slice(0, 500) } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: reason ? "land.free_shares_declined" : "land.free_shares_withdrawn", entityType: "land_share_sale", entityId: claim.id, after: { reason } });
  if (reason && claim.investorMemberId) await landNotify(scope, { type: LandNotice.ShareClaimDeclined, memberIds: [claim.investorMemberId], actorUserId: auth.userId, entityType: "land_share_sale", entityId: claim.id, email: true,
    title: "Share request declined", body: `Your request for ${claim.shares} ${claim.shares === 1 ? "share" : "shares"} was declined: ${reason}` });
  const [view] = await listSales(scope, claim.id);
  return ok(res, view);
}));

router.patch("/sales/:id", requireRoles("accountant", "approver", "admin"), validateParams(idParamSchema), validateBody(saleUpdateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const body = saleUpdateSchema.parse(req.body);
  const sale = await prisma.landShareSale.findFirst({ where: { ...scope, id: req.params.id } });
  if (!sale) throw notFound("Share sale not found");
  if (!("status" in body)) {
    // Buyer details only; shares, price and plan stay as sold.
    const updated = await prisma.landShareSale.update({ where: { id: sale.id }, data: {
      buyerName: body.buyer_name, buyerMobile: body.buyer_mobile === undefined ? undefined : body.buyer_mobile || null,
      buyerEmail: body.buyer_email === undefined ? undefined : body.buyer_email || null, buyerAddress: body.buyer_address === undefined ? undefined : body.buyer_address || null,
      note: body.note === undefined ? undefined : body.note || null
    } });
    // The buyer's record in the share project follows the name, email and address (their mobile is their login, so it stays).
    if (sale.fundMemberId) await prisma.member.updateMany({ where: { id: sale.fundMemberId, tenantId: scope.tenantId }, data: {
      name: body.buyer_name, email: body.buyer_email === undefined ? undefined : body.buyer_email || null, address: body.buyer_address === undefined ? undefined : body.buyer_address || null
    } });
    await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.sale_buyer_updated", entityType: "land_share_sale", entityId: sale.id, before: sale, after: updated });
    const [view] = await listSales(scope, sale.id);
    return ok(res, view);
  }
  if (!auth.roles.some((role) => role === "owner" || role === "admin" || role === "approver")) throw forbidden("Only an approver or admin can cancel a share sale");
  if (sale.status === "cancelled") return ok(res, sale);
  const paid = await prisma.landLink.count({ where: { ...scope, saleId: sale.id } });
  if (paid > 0) throw conflict("This sale has payments. Reverse its income entries before cancelling it.");
  const updated = await prisma.$transaction(async (tx) => {
    // Units go back to the pool, unless one was already handed over.
    if (await tx.landUnit.findFirst({ where: { ...scope, saleId: sale.id, handedOverOn: { not: null } } })) throw conflict("A unit of this sale was already handed over");
    const row = await tx.landShareSale.update({ where: { id: sale.id }, data: { status: "cancelled" } });
    await tx.landUnit.updateMany({ where: { ...scope, saleId: sale.id }, data: { saleId: null, drawId: null, allocatedAt: null } });
    await releaseBuyerShares(tx, sale);
    return row;
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.sale_cancelled", entityType: "land_share_sale", entityId: sale.id, before: sale, after: updated });
  return ok(res, updated);
}));

router.post("/sales/:id/payments", requireRoles("accountant", "approver", "admin"), validateParams(idParamSchema), validateBody(salePaymentSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = salePaymentSchema.parse(req.body), scope = scopeOf(auth);
  if (!await canRecordIncome(auth.tenantId, auth.roles)) throw forbidden("Your project income approval flow does not allow this role to record income");
  const result = await financialTransaction(async (tx) => {
    const old = await tx.accountTransaction.findFirst({ where: { ...scope, requestKey: body.request_key } });
    if (old) {
      const link = await tx.landLink.findFirst({ where: { ...scope, entryType: "income", entryId: old.id } });
      if (link?.saleId !== req.params.id || old.amount !== body.amount || old.accountId !== body.account_id) throw conflict("Request key already used for a different payment");
      return old;
    }
    const sale = await tx.landShareSale.findFirst({ where: { ...scope, id: req.params.id } });
    if (!sale) throw notFound("Share sale not found");
    if (sale.status !== "active") throw badRequest("This sale was cancelled");
    const links = await tx.landLink.findMany({ where: { ...scope, saleId: sale.id }, select: { entryId: true } });
    const collected = links.length ? (await tx.accountTransaction.aggregate({ where: { ...scope, id: { in: links.map((link) => link.entryId) }, reversedAt: null }, _sum: { amount: true } }))._sum.amount ?? 0 : 0;
    if (body.amount > sale.totalAmount - collected) throw badRequest(`Only ${sale.totalAmount - collected} taka is left to collect on this sale`);
    const account = await tx.account.findFirst({ where: { ...scope, id: body.account_id } });
    if (!account) throw notFound("Account not found");
    if (account.balance > MAX_MONEY - body.amount) throw badRequest("Account balance would exceed the supported amount");
    if (body.file_id && !await tx.upload.findFirst({ where: { ...scope, id: body.file_id, deletedAt: null }, select: { id: true } })) throw notFound("Attachment not found");
    const updated = await tx.account.update({ where: { id: account.id }, data: { balance: { increment: body.amount } } });
    const source = `Share sale · ${sale.buyerName}`;
    const income = await tx.accountTransaction.create({ data: { ...scope, accountId: account.id, direction: "money_in", amount: body.amount, referenceType: "income", referenceId: account.id, incomeSource: source.slice(0, 120), description: body.note ?? `${sale.shares} shares to ${sale.buyerName}`, occurredOn: day(body.payment_date), balanceAfter: updated.balance, createdById: auth.userId, requestKey: body.request_key } });
    await tx.landLink.create({ data: { ...scope, entryType: "income", entryId: income.id, purpose: "share_sale", saleId: sale.id, createdById: auth.userId } });
    if (body.file_id) await tx.landDocument.create({ data: { ...scope, fileId: body.file_id, title: `Payment receipt · ${sale.buyerName}`.slice(0, 150), category: "receipt", entryType: "income", entryId: income.id, saleId: sale.id, documentDate: day(body.payment_date), uploadedById: auth.userId } });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.sale_payment_recorded", entityType: "account_transaction", entityId: income.id, after: { sale_id: sale.id, account_id: account.id, amount: body.amount, balance_after: updated.balance } } });
    return income;
  });
  return created(res, { id: result.id, amount: result.amount, account_id: result.accountId, balance_after: result.balanceAfter });
}));

/** The linked fund project, when it still exists in this organization. */
async function activeShareProjectId(tenantId: string, id: string | undefined) {
  if (!id) return null;
  return (await prisma.project.findFirst({ where: { id, tenantId, isActive: true, projectType: "fund_shares" }, select: { id: true } }))?.id ?? null;
}

router.get("/profit", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const overview = await landOverview(scope, auth);
  return ok(res, { profit: overview.profit, investors: overview.members, members_visible: overview.members_visible, distributions: await listDistributions(scope, auth) });
}));

router.post("/distributions/preview", requireRoles("admin"), validateBody(distributionPreviewSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = distributionPreviewSchema.parse(req.body);
  return ok(res, await previewDistribution(scopeOf(auth), body.total_amount));
}));

/** Pays every investor their part of the total, by what each invested: one money-out entry per investor. */
router.post("/distributions", requireRoles("admin"), validateBody(distributionCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = distributionCreateSchema.parse(req.body), scope = scopeOf(auth);
  const result = await financialTransaction(async (tx) => {
    const old = await tx.landProfitDistribution.findFirst({ where: { ...scope, requestKey: body.request_key } });
    if (old) {
      if (old.totalAmount !== body.total_amount || old.accountId !== body.account_id) throw conflict("Request key already used for a different distribution");
      return old;
    }
    const rows = splitByInvestment(body.total_amount, await landInvestors(tx, scope));
    if (!rows.length) throw badRequest("No investor has put money in yet, so there is nobody to pay.");
    const account = await tx.account.findFirst({ where: { ...scope, id: body.account_id } });
    if (!account) throw notFound("Account not found");
    if (account.balance < body.total_amount) throw badRequest(`${account.name} holds ${account.balance} taka, less than this distribution.`);
    const distribution = await tx.landProfitDistribution.create({ data: { ...scope, title: body.title, distributedOn: day(body.distributed_on), totalAmount: body.total_amount, accountId: account.id, note: body.note, requestKey: body.request_key, createdById: auth.userId } });
    let balance = account.balance;
    for (const row of rows) {
      let transactionId: string | null = null;
      if (row.amount > 0) {
        balance -= row.amount;
        const entry = await tx.accountTransaction.create({ data: {
          ...scope, accountId: account.id, direction: "money_out", amount: row.amount, referenceType: LAND_PAYOUT_REFERENCE, referenceId: distribution.id,
          description: `${body.title} · ${row.name}`.slice(0, 250), occurredOn: day(body.distributed_on), balanceAfter: balance, createdById: auth.userId
        } });
        transactionId = entry.id;
      }
      await tx.landProfitPayout.create({ data: { ...scope, distributionId: distribution.id, memberId: row.id, investedAmount: row.invested, shareBasisPoints: row.basis_points, amount: row.amount, transactionId } });
    }
    await tx.account.update({ where: { id: account.id }, data: { balance: { decrement: body.total_amount } } });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.profit_distributed", entityType: "land_profit_distribution", entityId: distribution.id, after: { total_amount: body.total_amount, account_id: account.id, investors: rows.length, balance_after: balance } } });
    return distribution;
  }, 20_000);
  const [view] = (await listDistributions(scope, auth)).filter((row) => row.id === result.id);
  // Each investor hears their own amount.
  const full = (await listDistributions(scope, { roles: ["owner"], memberId: null })).find((row) => row.id === result.id);
  for (const payout of full?.payouts ?? []) {
    if (payout.amount <= 0) continue;
    await landNotify(scope, { type: LandNotice.PayoutMade, memberIds: [payout.member_id], actorUserId: auth.userId, entityType: "land_profit_distribution", entityId: result.id, email: true,
      title: "Payout made to you", body: `${body.title}: Tk ${payout.amount.toLocaleString("en-IN")} paid to you, your ${payout.share_percent}% of Tk ${body.total_amount.toLocaleString("en-IN")} by what you invested.` });
  }
  return created(res, view);
}));

/**
 * When shares are ready to sell, buyers join a fund project of their own: a new one, or an existing fund project.
 * Buyers already sold to are added straight away; later buyers join as each sale is recorded.
 */
router.post("/share-project", requireRoles("admin"), validateBody(shareProjectSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = shareProjectSchema.parse(req.body), scope = scopeOf(auth);
  const land = await requireLandProject(scope), settings = landSettings(land.landSettings);
  if (await activeShareProjectId(scope.tenantId, settings.share_project_id)) throw conflict("This land project already has a share project.");
  let target: { id: string; name: string };
  if (body.mode === ShareProjectMode.Create) {
    if (!await isOrganizationOwner(auth.tenantId, auth.userId)) throw forbidden("Only the organization owner can create a project.");
    await assertProjectCapacity(auth.tenantId);
    const staff = await prisma.projectMembership.findMany({ where: { ...scope, isActive: true, customRoleId: null, role: { in: ["owner", "admin", "accountant", "approver", "cashier", "auditor"] } }, select: { userId: true, role: true } });
    target = await prisma.$transaction(async (tx) => {
      await seedMemberDocumentTitles(tx, auth.tenantId, "fund_shares");
      const created = await tx.project.create({ data: { tenantId: auth.tenantId, name: body.name, projectType: "fund_shares", totalShares: 1, address: body.address ?? land.address } });
      // The land project's team runs the share project too.
      for (const member of [...staff, { userId: auth.userId, role: "admin" as const }]) {
        await tx.projectMembership.upsert({
          where: { projectId_userId_role: { projectId: created.id, userId: member.userId, role: member.role } },
          update: { isActive: true }, create: { tenantId: auth.tenantId, projectId: created.id, userId: member.userId, role: member.role }
        });
      }
      await tx.account.create({ data: { tenantId: auth.tenantId, projectId: created.id, name: "Cash", type: "cash", isDefault: true } });
      return { id: created.id, name: created.name };
    });
    await writeAudit({ tenantId: auth.tenantId, projectId: target.id, actorUserId: auth.userId, action: "project.created", entityType: "project", entityId: target.id, after: { ...target, from_land_project: scope.projectId } });
  } else {
    const found = await prisma.project.findFirst({ where: { id: body.project_id, tenantId: auth.tenantId, isActive: true } });
    if (!found || found.projectType !== "fund_shares") throw notFound("Choose an active Fund / Shares project in this organization.");
    const manages = await prisma.projectMembership.findFirst({ where: { tenantId: auth.tenantId, projectId: found.id, userId: auth.userId, isActive: true, role: { in: ["owner", "admin"] } } });
    if (!manages && !await isOrganizationOwner(auth.tenantId, auth.userId)) throw forbidden("You need to be an admin of that project to link it.");
    target = { id: found.id, name: found.name };
  }
  const sales = await prisma.landShareSale.findMany({ where: { ...scope, status: "active", fundMemberId: null }, orderBy: { createdAt: "asc" } });
  let added = 0, skipped = 0;
  await prisma.$transaction(async (tx) => {
    await tx.project.update({ where: { id: scope.projectId }, data: { landSettings: { ...settings, share_project_id: target.id } as Prisma.InputJsonValue } });
    for (const sale of sales) {
      if (await syncBuyerToShareProject(tx, { tenantId: scope.tenantId, shareProjectId: target.id, sale })) added++; else skipped++;
    }
  }, { timeout: 60_000 });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.share_project_linked", entityType: "project", entityId: scope.projectId, after: { share_project_id: target.id, buyers_added: added, buyers_without_mobile: skipped } });
  return ok(res, { project_id: target.id, name: target.name, buyers_added: added, buyers_without_mobile: skipped });
}));

router.get("/documents", validateQuery(documentQuerySchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), q = documentQuerySchema.parse(req.query), scope = scopeOf(auth);
  const rows = await prisma.landDocument.findMany({
    where: { ...scope, deletedAt: null, category: q.category, stageId: q.stage_id, entryType: q.entry_type, entryId: q.entry_id, saleId: q.sale_id },
    orderBy: [{ documentDate: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    include: { stage: { select: { title: true } } },
    take: 500
  });
  const files = await prisma.upload.findMany({ where: { ...scope, id: { in: rows.map((row) => row.fileId) } }, select: { id: true, fileName: true, mimeType: true, size: true } });
  const fileOf = new Map(files.map((file) => [file.id, file]));
  return ok(res, rows.map((row) => ({
    id: row.id, title: row.title, category: row.category, stage_id: row.stageId, stage_title: row.stage?.title ?? null,
    entry_type: row.entryType, entry_id: row.entryId, sale_id: row.saleId, document_date: row.documentDate?.toISOString().slice(0, 10) ?? null,
    note: row.note, file_id: row.fileId, file_name: fileOf.get(row.fileId)?.fileName ?? null, mime_type: fileOf.get(row.fileId)?.mimeType ?? null,
    size: fileOf.get(row.fileId)?.size ?? null, view_url: `/v1/uploads/${row.fileId}/view`, uploaded_by_id: row.uploadedById, created_at: row.createdAt
  })));
}));

router.post("/documents", requireRoles("accountant", "approver", "cashier", "admin", "member"), validateBody(documentCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = documentCreateSchema.parse(req.body), scope = scopeOf(auth);
  // An investor files only what they uploaded themselves.
  const file = await prisma.upload.findFirst({ where: { ...scope, id: body.file_id, deletedAt: null, ...(isLandInvestorOnly(auth.roles) ? { userId: auth.userId } : {}) }, select: { id: true } });
  if (!file) throw notFound("Upload the file first");
  await assertStage(prisma, scope, body.stage_id);
  if (body.entry_type && body.entry_id) await assertEntry(prisma, scope, body.entry_type, body.entry_id);
  if (body.sale_id && !await prisma.landShareSale.findFirst({ where: { ...scope, id: body.sale_id }, select: { id: true } })) throw notFound("Share buyer not found");
  const document = await prisma.landDocument.create({ data: { ...scope, fileId: body.file_id, title: body.title, category: body.category, stageId: body.stage_id ?? null, entryType: body.entry_type ?? null, entryId: body.entry_id ?? null, saleId: body.sale_id ?? null, documentDate: body.document_date ? day(body.document_date) : null, note: body.note, uploadedById: auth.userId } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.document_added", entityType: "land_document", entityId: document.id, after: document });
  return created(res, document);
}));

router.delete("/documents/:id", requireRoles("accountant", "approver", "cashier", "admin", "member"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const document = await prisma.landDocument.findFirst({ where: { ...scope, id: req.params.id, deletedAt: null } });
  if (!document) throw notFound("Document not found");
  const manage = auth.roles.some((role) => role === "owner" || role === "admin");
  if (!manage && document.uploadedById !== auth.userId) throw forbidden("Only an admin or the person who added it can remove this document");
  // Removal keeps the record and its file for the audit trail.
  const removed = await prisma.landDocument.update({ where: { id: document.id }, data: { deletedAt: new Date() } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.document_removed", entityType: "land_document", entityId: document.id, before: document, after: removed });
  return ok(res, { id: document.id, removed: true });
}));

router.get("/missing-documents", requireRoles("staff", "cashier", "member"), asyncHandler(async (req, res) => {
  return ok(res, await missingDocuments(scopeOf(requireProjectContext(req))));
}));

export { router as landRouter };
