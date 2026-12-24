import { Router } from "express";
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
import { notifyProjectMembers } from "../../core/notifications/notification.service.js";
import { financialTransaction } from "../accounting/transaction.js";
import { createScheduleWithMemberAmounts } from "../schedules/schedule-creation.service.js";
import {
  callCreateSchema, categoryCreateSchema, categoryUpdateSchema, documentCreateSchema, documentQuerySchema, landSettings, landSettingsSchema, linkSchema, MAX_MONEY,
  saleCreateSchema, salePaymentSchema, saleUpdateSchema, SalePlanLabel, splitContribution, stageCreateSchema, stageUpdateSchema
} from "./land.policy.js";
import { assertEntry, assertStage, canRecordIncome, landOverview, listCalls, listCategories, listSales, missingDocuments, requireLandProject, seedLandExpenseCategoriesIfNone, seedLandStages } from "./land.service.js";

const router = Router();
const day = (value: string) => new Date(`${value}T00:00:00Z`);
const scopeOf = (auth: { tenantId: string; projectId: string }) => ({ tenantId: auth.tenantId, projectId: auth.projectId });

router.use(requireProject, requireRoles("any"), asyncHandler(async (req, _res, next) => {
  await requireLandProject(scopeOf(requireProjectContext(req)));
  next();
}));

router.get("/overview", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  await seedLandExpenseCategoriesIfNone(prisma, scopeOf(auth));
  return ok(res, await landOverview(scopeOf(auth), auth));
}));

router.put("/settings", requireRoles("admin"), validateBody(landSettingsSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = landSettingsSchema.parse(req.body);
  const before = await prisma.project.findFirstOrThrow({ where: { id: auth.projectId, tenantId: auth.tenantId }, select: { landSettings: true } });
  await prisma.project.update({ where: { id: auth.projectId }, data: { landSettings: body as Prisma.InputJsonValue } });
  await writeAudit({ tenantId: auth.tenantId, projectId: auth.projectId, actorUserId: auth.userId, action: "land.settings_updated", entityType: "project", entityId: auth.projectId, before: before.landSettings, after: body });
  return ok(res, body);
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

router.get("/calls", requireRoles("staff", "cashier"), asyncHandler(async (req, res) => {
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
  try {
    await notifyProjectMembers({ ...scope, actorUserId: auth.userId, type: "schedule.created", title: "New contribution call", body: `${result.schedule.name} is now available for payment.`, entityType: "schedule", entityId: result.schedule.id });
  } catch (error) {
    console.error("[land] failed to announce contribution call", error);
  }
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
    if (eligible.length === 0) throw badRequest(body.split_method === "ownership" ? "Give members their shares before splitting by ownership" : "Add members before raising a call");
    rows = splitContribution(body.total_amount!, eligible, body.split_method);
  }
  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  if (total > MAX_MONEY) throw badRequest("The call total is larger than the supported amount");
  return { total, rows: rows.map((row) => ({ member_id: row.memberId, name: nameOf.get(row.memberId)?.name ?? "", shares: nameOf.get(row.memberId)?.shares ?? 0, amount: row.amount })) };
}

router.put("/links", requireRoles("accountant", "approver", "admin"), validateBody(linkSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = linkSchema.parse(req.body), scope = scopeOf(auth);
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

router.get("/links", requireRoles("staff", "cashier"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const links = await prisma.landLink.findMany({ where: scopeOf(auth) });
  return ok(res, links.map((link) => ({ entry_type: link.entryType, entry_id: link.entryId, stage_id: link.stageId, purpose: link.purpose, sale_id: link.saleId })));
}));

router.get("/share-categories", requireRoles("staff", "cashier"), asyncHandler(async (req, res) => {
  return ok(res, await listCategories(scopeOf(requireProjectContext(req))));
}));

router.post("/share-categories", requireRoles("admin"), validateBody(categoryCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = categoryCreateSchema.parse(req.body), scope = scopeOf(auth);
  if (await prisma.landShareCategory.findFirst({ where: { ...scope, name: { equals: body.name, mode: "insensitive" } } })) throw conflict("A share category with this name already exists");
  const sortOrder = body.sort_order ?? ((await prisma.landShareCategory.aggregate({ where: scope, _max: { sortOrder: true } }))._max.sortOrder ?? 0) + 10;
  const category = await prisma.landShareCategory.create({ data: { ...scope, name: body.name, description: body.description || null, sharesForSale: body.shares_for_sale, askingPrice: body.asking_price, sortOrder, createdById: auth.userId } });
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
  if (sharesForSale * askingPrice > MAX_MONEY) throw badRequest("Shares times the asking price is larger than the supported amount");
  const category = await prisma.landShareCategory.update({ where: { id: before.id }, data: {
    name: body.name, description: body.description === undefined ? undefined : body.description || null, sharesForSale: body.shares_for_sale, askingPrice: body.asking_price,
    sortOrder: body.sort_order, isActive: body.is_active
  } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.share_category_updated", entityType: "land_share_category", entityId: category.id, before, after: category });
  return ok(res, (await listCategories(scope)).find((row) => row.id === category.id));
}));

router.get("/sales", requireRoles("staff", "cashier"), asyncHandler(async (req, res) => {
  return ok(res, await listSales(scopeOf(requireProjectContext(req))));
}));

router.get("/sales/:id", requireRoles("staff", "cashier"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const [sale] = await listSales(scopeOf(requireProjectContext(req)), req.params.id);
  if (!sale) throw notFound("Share sale not found");
  return ok(res, sale);
}));

router.post("/sales", requireRoles("accountant", "approver", "admin"), validateBody(saleCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = saleCreateSchema.parse(req.body), scope = scopeOf(auth);
  const project = await requireLandProject(scope);
  const settings = landSettings(project.landSettings);
  const total = body.shares * body.price_per_share;
  const plan = body.plan ?? [{ label: SalePlanLabel.FullPrice, due_date: body.sale_date, amount: total }];
  const sale = await prisma.$transaction(async (tx) => {
    // One sale at a time per project, so two people cannot sell the last shares twice.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`land-sale:${scope.projectId}`}, 0))::text`;
    const openCategories = await tx.landShareCategory.count({ where: { ...scope, isActive: true } });
    if (body.category_id) {
      const category = await tx.landShareCategory.findFirst({ where: { ...scope, id: body.category_id } });
      if (!category) throw notFound("Share category not found");
      if (!category.isActive) throw badRequest(`${category.name} is closed for sale`);
      const sold = (await tx.landShareSale.aggregate({ where: { ...scope, categoryId: category.id, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
      if (sold + body.shares > category.sharesForSale) throw badRequest(`Only ${Math.max(0, category.sharesForSale - sold)} ${category.name} shares are left to sell`);
    } else if (openCategories) {
      throw badRequest("Choose a share category for this sale");
    } else if (settings.sale_total_shares) {
      const sold = (await tx.landShareSale.aggregate({ where: { ...scope, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
      if (sold + body.shares > settings.sale_total_shares) throw badRequest(`Only ${Math.max(0, settings.sale_total_shares - sold)} shares are left to sell`);
    }
    const row = await tx.landShareSale.create({ data: {
      ...scope, categoryId: body.category_id ?? null, buyerName: body.buyer_name, buyerMobile: body.buyer_mobile || null, buyerEmail: body.buyer_email || null, buyerAddress: body.buyer_address || null,
      shares: body.shares, pricePerShare: body.price_per_share, totalAmount: total, saleDate: day(body.sale_date), note: body.note, createdById: auth.userId
    } });
    await tx.landSaleInstallment.createMany({ data: plan.map((item, index) => ({ ...scope, saleId: row.id, label: item.label, amount: item.amount, dueDate: day(item.due_date), sortOrder: (index + 1) * 10 })) });
    return row;
  });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.sale_created", entityType: "land_share_sale", entityId: sale.id, after: { ...sale, plan } });
  const [view] = await listSales(scope, sale.id);
  return created(res, view);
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
    await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.sale_buyer_updated", entityType: "land_share_sale", entityId: sale.id, before: sale, after: updated });
    const [view] = await listSales(scope, sale.id);
    return ok(res, view);
  }
  if (!auth.roles.some((role) => role === "owner" || role === "admin" || role === "approver")) throw forbidden("Only an approver or admin can cancel a share sale");
  if (sale.status === "cancelled") return ok(res, sale);
  const paid = await prisma.landLink.count({ where: { ...scope, saleId: sale.id } });
  if (paid > 0) throw conflict("This sale has payments. Reverse its income entries before cancelling it.");
  const updated = await prisma.landShareSale.update({ where: { id: sale.id }, data: { status: "cancelled" } });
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

router.post("/documents", requireRoles("accountant", "approver", "cashier", "admin"), validateBody(documentCreateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = documentCreateSchema.parse(req.body), scope = scopeOf(auth);
  const file = await prisma.upload.findFirst({ where: { ...scope, id: body.file_id, deletedAt: null }, select: { id: true } });
  if (!file) throw notFound("Upload the file first");
  await assertStage(prisma, scope, body.stage_id);
  if (body.entry_type && body.entry_id) await assertEntry(prisma, scope, body.entry_type, body.entry_id);
  if (body.sale_id && !await prisma.landShareSale.findFirst({ where: { ...scope, id: body.sale_id }, select: { id: true } })) throw notFound("Share buyer not found");
  const document = await prisma.landDocument.create({ data: { ...scope, fileId: body.file_id, title: body.title, category: body.category, stageId: body.stage_id ?? null, entryType: body.entry_type ?? null, entryId: body.entry_id ?? null, saleId: body.sale_id ?? null, documentDate: body.document_date ? day(body.document_date) : null, note: body.note, uploadedById: auth.userId } });
  await writeAudit({ ...scope, actorUserId: auth.userId, action: "land.document_added", entityType: "land_document", entityId: document.id, after: document });
  return created(res, document);
}));

router.delete("/documents/:id", requireRoles("accountant", "approver", "cashier", "admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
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

router.get("/missing-documents", requireRoles("staff", "cashier"), asyncHandler(async (req, res) => {
  return ok(res, await missingDocuments(scopeOf(requireProjectContext(req))));
}));

export { router as landRouter };
