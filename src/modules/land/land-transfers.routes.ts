import { Router, type Request } from "express";
import type { Role } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, forbidden, notFound } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireRoles } from "../../core/security/auth.middleware.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams } from "../../core/validation/validate.js";
import { normalizedMobile, tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { assertPersonCapacity } from "../../core/subscription/quota.service.js";
import { buildProjectInvitationLink, invitationWording, resolveAppDownloadLink, sendProjectInvitationEmail } from "../../core/invitations/project-invitation.service.js";
import { financialTransaction } from "../accounting/transaction.js";
import { MAX_MONEY, landSettings, stakeParts } from "./land.policy.js";
import { landInvestors } from "./land.service.js";
import {
  TRANSFER_FEE_SOURCE, TransferBuyerKind, TransferStatus, transferCompleteSchema, transferRejectSchema, transferRequestSchema
} from "./land-extras.policy.js";
import { LandNotice, landNotify } from "./land-notify.js";

/** Investors handing their stake to someone else, and share buyers' sign-in invitations. Mounted inside the land router. */
const router = Router();
type Scope = { tenantId: string; projectId: string };
type CompleteBody = ReturnType<typeof transferCompleteSchema.parse>;
const day = (value: string) => new Date(`${value}T00:00:00Z`);
const scopeOf = (auth: { tenantId: string; projectId: string }) => ({ tenantId: auth.tenantId, projectId: auth.projectId });
const isManager = (roles: Role[]) => roles.some((role) => role === "owner" || role === "admin");
const sum = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((total, row) => total + pick(row), 0);

async function listTransfers(scope: Scope) {
  const rows = await prisma.landStakeTransfer.findMany({
    where: scope, orderBy: [{ createdAt: "desc" }],
    include: { seller: { select: { id: true, name: true } }, buyer: { select: { id: true, name: true } }, feeAccount: { select: { name: true } } }
  });
  return rows.map((row) => ({
    id: row.id, status: row.status, shares: row.shares, invested_amount: row.investedAmount, price: row.price,
    seller: row.seller, buyer: row.buyer, fee_amount: row.feeAmount, fee_paid_by: row.feePaidBy, fee_account_name: row.feeAccount?.name ?? null,
    note: row.note, decision_note: row.decisionNote, requested_by_id: row.requestedById,
    requested_at: row.createdAt.toISOString(), transferred_on: row.transferredOn?.toISOString().slice(0, 10) ?? null
  }));
}

router.get("/transfers", asyncHandler(async (req, res) => ok(res, await listTransfers(scopeOf(requireProjectContext(req))))));

/** An investor asks to sell part or all of their stake. Anyone the owner or an admin approves can buy it. */
router.post("/transfers/request", requireRoles("member"), validateBody(transferRequestSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = transferRequestSchema.parse(req.body), scope = scopeOf(auth);
  const own = new Set([auth.memberId, ...(auth.memberIds ?? [])].filter(Boolean) as string[]);
  const memberId = body.member_id ?? auth.memberId;
  if (!memberId || !own.has(memberId)) throw forbidden("You can only sell your own stake");
  const member = await prisma.member.findFirst({ where: { ...scope, id: memberId, status: "active" } });
  if (!member) throw notFound("Your investor record was not found");
  if (body.shares > member.shares) throw badRequest(`You hold ${stakeParts(member.shares)}`);
  if (await prisma.landStakeTransfer.findFirst({ where: { ...scope, sellerMemberId: member.id, status: TransferStatus.Requested } })) throw conflict("You already have a sale request waiting. Cancel it to ask again.");
  const transfer = await prisma.landStakeTransfer.create({ data: { ...scope, sellerMemberId: member.id, shares: body.shares, price: body.asking_price ?? null, note: body.note ?? null, requestedById: auth.userId } });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.transfer_requested", entityType: "land_stake_transfer", entityId: transfer.id, after: { member_id: member.id, shares: body.shares, asking_price: body.asking_price ?? null } } });
  await landNotify(scope, { type: LandNotice.TransferRequested, roles: ["owner", "admin"], actorUserId: auth.userId, entityType: "land_stake_transfer", entityId: transfer.id, email: true,
    title: "An investor wants to sell", body: `${member.name} wants to sell ${stakeParts(body.shares)}${body.asking_price ? ` for Tk ${body.asking_price.toLocaleString("en-IN")}` : ""}. Find or approve a buyer in Stake transfers.` });
  return created(res, (await listTransfers(scope)).find((row) => row.id === transfer.id));
}));

/**
 * Moves shares and investment from the seller to the buyer, records the fee as project income and, for a new
 * person, creates their investor record and login. Idempotent by request key.
 */
async function completeTransfer(req: Request, body: CompleteBody, requestId?: string) {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  let newMobile: string | null = null;
  if (body.buyer.kind === TransferBuyerKind.New) {
    newMobile = normalizedMobile(body.buyer.mobile);
    if (!newMobile) throw badRequest("Enter the buyer's mobile number");
    await assertPersonCapacity(auth.tenantId, { mobile: newMobile, email: body.buyer.email });
  }
  const result = await financialTransaction(async (tx) => {
    const repeat = await tx.landStakeTransfer.findFirst({ where: { ...scope, requestKey: body.request_key } });
    if (repeat) {
      if (repeat.status !== TransferStatus.Completed || (requestId && repeat.id !== requestId)) throw conflict("This request key was used for another transfer");
      return { transferId: repeat.id, newBuyer: null, sellerId: repeat.sellerMemberId, buyerId: repeat.buyerMemberId!, sellerName: "", buyerName: "" };
    }
    const request = requestId ? await tx.landStakeTransfer.findFirst({ where: { ...scope, id: requestId } }) : null;
    if (requestId && !request) throw notFound("Transfer request not found");
    if (request && request.status !== TransferStatus.Requested) throw badRequest("This request was already decided");
    const sellerId = request?.sellerMemberId ?? body.seller_member_id;
    if (!sellerId) throw badRequest("Choose the investor who is selling");
    const seller = await tx.member.findFirst({ where: { ...scope, id: sellerId, status: "active" } });
    if (!seller) throw notFound("The selling investor was not found");
    if (body.shares > seller.shares) throw badRequest(`${seller.name} holds ${stakeParts(seller.shares)}`);
    const dues = await tx.due.findMany({ where: { ...scope, memberId: seller.id }, select: { amount: true, waivedAmount: true, paidAmount: true } });
    const owed = sum(dues, (row) => Math.max(0, row.amount - row.waivedAmount - row.paidAmount));
    if (owed > 0) throw badRequest(`${seller.name} still owes Tk ${owed.toLocaleString("en-IN")} on investment calls. Settle that before the transfer.`);
    const invested = (await landInvestors(tx, scope)).find((row) => row.id === seller.id)?.invested ?? 0;
    if (body.invested_amount > invested) throw badRequest(`${seller.name} has Tk ${invested.toLocaleString("en-IN")} invested`);
    const sellsAll = body.shares === seller.shares;
    if (sellsAll && body.invested_amount !== invested) throw badRequest("When the whole stake goes, all of the investment goes with it");

    let buyerId: string, buyerName: string, newBuyer: { userId: string; memberId: string; name: string; mobile: string; email: string | null } | null = null;
    if (body.buyer.kind === TransferBuyerKind.Existing) {
      const buyer = await tx.member.findFirst({ where: { ...scope, id: body.buyer.member_id, status: "active" } });
      if (!buyer) throw notFound("The buying investor was not found");
      if (buyer.id === seller.id) throw badRequest("The buyer must be someone other than the seller");
      await tx.member.update({ where: { id: buyer.id }, data: { shares: { increment: body.shares } } });
      buyerId = buyer.id; buyerName = buyer.name;
    } else {
      const mobile = newMobile!;
      const active = await tx.member.findFirst({ where: { ...scope, mobile, status: "active" } });
      if (active) throw badRequest(`${active.name} already invests with this mobile number. Choose them as an existing investor.`);
      const user = await tenantAccounts(tx).upsert({
        where: { tenantId_mobile: { tenantId: auth.tenantId, mobile } }, update: {},
        create: { tenantId: auth.tenantId, name: body.buyer.name, mobile, email: body.buyer.email ?? undefined }
      });
      const past = await tx.member.findFirst({ where: { ...scope, mobile } });
      const member = past
        ? await tx.member.update({ where: { id: past.id }, data: { status: "active", shares: body.shares, userId: past.userId ?? user.id } })
        : await tx.member.create({ data: { ...scope, userId: user.id, name: body.buyer.name, mobile, email: body.buyer.email ?? null, address: body.buyer.address ?? null, shares: body.shares } });
      await tx.projectMembership.upsert({
        where: { projectId_userId_role: { projectId: auth.projectId, userId: user.id, role: "member" } },
        update: { memberId: member.id, isActive: true },
        create: { ...scope, userId: user.id, memberId: member.id, role: "member" }
      });
      buyerId = member.id; buyerName = member.name;
      newBuyer = { userId: user.id, memberId: member.id, name: member.name, mobile, email: body.buyer.email ?? null };
    }
    // A seller with no stake left stops being an investor; their past payments, receipts and payouts stay on record.
    await tx.member.update({ where: { id: seller.id }, data: sellsAll ? { status: "inactive" } : { shares: seller.shares - body.shares } });
    // Their investor sign-in ends too, as when a fund member transfers out. Any team role they hold is separate and stays.
    if (sellsAll) await tx.projectMembership.updateMany({ where: { ...scope, memberId: seller.id, role: "member" }, data: { isActive: false } });

    let feeTransactionId: string | null = null;
    if (body.fee_amount > 0) {
      const account = await tx.account.findFirst({ where: { ...scope, id: body.fee_account_id } });
      if (!account) throw notFound("Fee account not found");
      if (account.balance > MAX_MONEY - body.fee_amount) throw badRequest("Account balance would exceed the supported amount");
      const updated = await tx.account.update({ where: { id: account.id }, data: { balance: { increment: body.fee_amount } } });
      const fee = await tx.accountTransaction.create({ data: {
        ...scope, accountId: account.id, direction: "money_in", amount: body.fee_amount, referenceType: "income", referenceId: account.id,
        incomeSource: `${TRANSFER_FEE_SOURCE} · ${seller.name} to ${buyerName}`.slice(0, 120),
        description: `${TRANSFER_FEE_SOURCE}: ${stakeParts(body.shares)} from ${seller.name} to ${buyerName}, paid by the ${body.fee_paid_by}`.slice(0, 300),
        balanceAfter: updated.balance, createdById: auth.userId, occurredOn: day(body.transferred_on)
      } });
      feeTransactionId = fee.id;
    }
    const data = {
      sellerMemberId: seller.id, buyerMemberId: buyerId, shares: body.shares, investedAmount: body.invested_amount, price: body.price ?? request?.price ?? null,
      feeAmount: body.fee_amount, feePaidBy: body.fee_amount > 0 ? body.fee_paid_by! : null, feeAccountId: body.fee_amount > 0 ? body.fee_account_id! : null, feeTransactionId,
      status: TransferStatus.Completed, note: body.note ?? request?.note ?? null, decidedById: auth.userId, transferredOn: day(body.transferred_on), requestKey: body.request_key
    };
    const transfer = request
      ? await tx.landStakeTransfer.update({ where: { id: request.id }, data })
      : await tx.landStakeTransfer.create({ data: { ...scope, ...data, requestedById: auth.userId } });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.transfer_completed", entityType: "land_stake_transfer", entityId: transfer.id, after: { seller_id: seller.id, buyer_id: buyerId, shares: body.shares, invested_amount: body.invested_amount, price: data.price, fee_amount: body.fee_amount, new_investor: !!newBuyer } } });
    return { transferId: transfer.id, newBuyer, sellerId: seller.id, buyerId, sellerName: seller.name, buyerName };
  }, 15_000);

  if (result.sellerName) {
    await landNotify(scope, { type: LandNotice.TransferCompleted, memberIds: [result.sellerId, result.buyerId], actorUserId: auth.userId, entityType: "land_stake_transfer", entityId: result.transferId, email: true,
      title: "Stake transfer completed", body: `${stakeParts(body.shares)} and Tk ${body.invested_amount.toLocaleString("en-IN")} of investment moved from ${result.sellerName} to ${result.buyerName}. Profit is now shared by the new amounts.` });
  }
  if (result.newBuyer?.email) await inviteInvestor(req, result.newBuyer);
  return result.transferId;
}

/** A person who just became an investor gets the usual sign-in invitation, worded for a land project. */
async function inviteInvestor(req: Request, person: { memberId: string; name: string; mobile: string; email: string | null }) {
  const auth = requireProjectContext(req);
  if (!person.email) return false;
  const project = await prisma.project.findFirst({ where: { id: auth.projectId, tenantId: auth.tenantId }, select: { name: true, projectType: true } });
  const link = buildProjectInvitationLink(req, { tenantId: auth.tenantId, projectId: auth.projectId, role: "member", mobile: person.mobile, email: person.email, memberId: person.memberId });
  try {
    return await sendProjectInvitationEmail({ to: person.email, inviteeName: person.name, projectName: project?.name ?? "your project", tenantId: auth.tenantId, projectId: auth.projectId, role: "member",
      mobile: person.mobile, email: person.email, memberId: person.memberId, invitationLink: link, appDownloadLink: resolveAppDownloadLink(link), ...invitationWording(project?.projectType ?? "land_development", "member") });
  } catch (error) { console.error("[land] investor invitation failed", error); return false; }
}

router.post("/transfers", requireRoles("admin"), validateBody(transferCompleteSchema), asyncHandler(async (req, res) => {
  const body = transferCompleteSchema.parse(req.body);
  if (!body.seller_member_id) throw badRequest("Choose the investor who is selling");
  const id = await completeTransfer(req, body);
  return created(res, (await listTransfers(scopeOf(requireProjectContext(req)))).find((row) => row.id === id));
}));

router.post("/transfers/:id/complete", requireRoles("admin"), validateParams(idParamSchema), validateBody(transferCompleteSchema), asyncHandler(async (req, res) => {
  const id = await completeTransfer(req, transferCompleteSchema.parse(req.body), String(req.params.id));
  return ok(res, (await listTransfers(scopeOf(requireProjectContext(req)))).find((row) => row.id === id));
}));

router.post("/transfers/:id/reject", requireRoles("admin"), validateParams(idParamSchema), validateBody(transferRejectSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = transferRejectSchema.parse(req.body);
  const updated = await prisma.landStakeTransfer.updateMany({ where: { ...scope, id: String(req.params.id), status: TransferStatus.Requested }, data: { status: TransferStatus.Rejected, decisionNote: body.reason, decidedById: auth.userId } });
  if (updated.count !== 1) throw badRequest("Only a waiting request can be declined");
  const row = (await listTransfers(scope)).find((item) => item.id === req.params.id)!;
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.transfer_rejected", entityType: "land_stake_transfer", entityId: row.id, after: { reason: body.reason } } });
  await landNotify(scope, { type: LandNotice.TransferRejected, memberIds: [row.seller.id], actorUserId: auth.userId, entityType: "land_stake_transfer", entityId: row.id, email: true,
    title: "Sale request declined", body: `Your request to sell ${stakeParts(row.shares)} was declined: ${body.reason}` });
  return ok(res, row);
}));

/** The investor who asked, or the owner or an admin, can withdraw a waiting request. */
router.post("/transfers/:id/cancel", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const row = await prisma.landStakeTransfer.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!row) throw notFound("Transfer request not found");
  if (row.requestedById !== auth.userId && !isManager(auth.roles)) throw forbidden("Only the investor who asked can withdraw this request");
  const updated = await prisma.landStakeTransfer.updateMany({ where: { id: row.id, status: TransferStatus.Requested }, data: { status: TransferStatus.Cancelled, decidedById: auth.userId } });
  if (updated.count !== 1) throw badRequest("Only a waiting request can be withdrawn");
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.transfer_cancelled", entityType: "land_stake_transfer", entityId: row.id } });
  return ok(res, (await listTransfers(scope)).find((item) => item.id === row.id));
}));

/* ───────────── Share buyers' sign-in to the shareholders' project ───────────── */

export const SHAREHOLDER_PORTAL_DESCRIPTION = "After signing in, you can see your shares, your payment plan and what you have paid, your allotted units and the building's notices.";

/** Emails a buyer their sign-in invitation to the shareholders' project and records when. False when it can't be sent. */
export async function inviteBuyer(req: Request, saleId: string) {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const [sale, project] = await Promise.all([
    prisma.landShareSale.findFirst({ where: { ...scope, id: saleId, status: "active" } }),
    prisma.project.findFirst({ where: { id: auth.projectId, tenantId: auth.tenantId }, select: { landSettings: true } })
  ]);
  const shareProjectId = landSettings(project?.landSettings).share_project_id;
  if (!sale?.buyerEmail || !sale.fundMemberId || !shareProjectId) return false;
  const shareProject = await prisma.project.findFirst({ where: { id: shareProjectId, tenantId: auth.tenantId, isActive: true }, select: { id: true, name: true } });
  const member = await prisma.member.findFirst({ where: { id: sale.fundMemberId, tenantId: auth.tenantId } });
  if (!shareProject || !member) return false;
  const link = buildProjectInvitationLink(req, { tenantId: auth.tenantId, projectId: shareProject.id, role: "member", mobile: member.mobile, email: sale.buyerEmail, memberId: member.id });
  let sent = false;
  try {
    sent = await sendProjectInvitationEmail({ to: sale.buyerEmail, inviteeName: sale.buyerName, projectName: shareProject.name, tenantId: auth.tenantId, projectId: shareProject.id, role: "member",
      mobile: member.mobile, email: sale.buyerEmail, memberId: member.id, invitationLink: link, appDownloadLink: resolveAppDownloadLink(link), roleLabel: "shareholder", portalDescription: SHAREHOLDER_PORTAL_DESCRIPTION });
  } catch (error) { console.error("[land] buyer invitation failed", error); }
  if (sent) await prisma.landShareSale.update({ where: { id: sale.id }, data: { buyerInvitedAt: new Date() } });
  return sent;
}

router.post("/sales/:id/invite", requireRoles("accountant", "approver", "admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const sale = await prisma.landShareSale.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!sale) throw notFound("Share sale not found");
  if (sale.status !== "active") throw badRequest("This sale was cancelled");
  if (!sale.buyerEmail) throw badRequest("Add the buyer's email first");
  if (!sale.fundMemberId) throw badRequest("Set up the shareholders' project and give the buyer a mobile number first");
  const sent = await inviteBuyer(req, sale.id);
  if (!sent) throw badRequest("The invitation email could not be sent. Check the email settings and try again.");
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "land.buyer_invited", entityType: "land_share_sale", entityId: sale.id, after: { email: sale.buyerEmail } } });
  return ok(res, { sent: true, invited_at: new Date().toISOString(), email: sale.buyerEmail });
}));

export { router as landTransfersRouter };
