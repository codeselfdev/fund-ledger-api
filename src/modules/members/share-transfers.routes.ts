import { Router, type Request } from "express";
import { Prisma } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, forbidden, notFound } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireProject, requireRoles } from "../../core/security/auth.middleware.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { hasAnyRole } from "../../core/security/roles.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams } from "../../core/validation/validate.js";
import { tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { assertPersonCapacity } from "../../core/subscription/quota.service.js";
import { notifyProjectMembers } from "../../core/notifications/notification.service.js";
import { financialTransaction } from "../accounting/transaction.js";
import { guardiansForSave } from "./member-contact.js";
import { assertMemberCanExit, assertNoActiveManagementRoles } from "./member-settlement.service.js";
import {
  SHARE_TRANSFER_FEE_SOURCE, ShareTransferBuyerKind, ShareTransferDues, ShareTransferNotice, ShareTransferStatus,
  dueStatusAfterChange, movedDueAmount, pastShareTransferSchema, plural, shareTransferCompleteSchema, shareTransferRejectSchema, shareTransferRequestSchema
} from "./share-transfer.policy.js";

/** Shareholders of a fund project selling some or all of their shares. Mounted at /v1/share-transfers. */
const router = Router();
router.use(requireProject);

type Scope = { tenantId: string; projectId: string };
type CompleteBody = ReturnType<typeof shareTransferCompleteSchema.parse>;
const scopeOf = (auth: Scope) => ({ tenantId: auth.tenantId, projectId: auth.projectId });
const isManager = (roles: string[]) => roles.some((role) => role === "owner" || role === "admin");
const day = (value: string) => new Date(`${value}T00:00:00Z`);
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const PENDING_DEPOSITS = ["submitted", "pending_accountant", "pending_approver"] as const;
const person = { select: { id: true, name: true, mid: true, status: true, shares: true } };
const include = { seller: person, buyer: person, feeAccount: { select: { name: true } } } satisfies Prisma.ShareTransferInclude;
type Row = Prisma.ShareTransferGetPayload<{ include: typeof include }>;

function view(row: Row) {
  return {
    id: row.id, status: row.status, shares: row.shares, price: row.price, dues_to: row.duesTo, moved_due: row.movedDue,
    fee_amount: row.feeAmount, fee_paid_by: row.feePaidBy, fee_account_name: row.feeAccount?.name ?? null, past_record: row.pastRecord,
    seller: row.seller, buyer: row.buyer, note: row.note, decision_note: row.decisionNote, requested_by_id: row.requestedById,
    requested_at: row.createdAt.toISOString(), transferred_on: row.transferredOn?.toISOString().slice(0, 10) ?? null
  };
}

/** Share transfers belong to fund projects; land projects have their own stake transfers. */
async function requireFundProject(scope: Scope) {
  const project = await prisma.project.findFirst({ where: { id: scope.projectId, tenantId: scope.tenantId }, select: { projectType: true } });
  if (!project) throw notFound("Project not found");
  if (project.projectType !== "fund_shares") throw badRequest("Share transfers are for fund projects");
}

async function assertMidFree(scope: Scope, mid: string | undefined, db: Prisma.TransactionClient | typeof prisma = prisma) {
  if (mid && await db.member.findFirst({ where: { ...scope, mid: { equals: mid, mode: "insensitive" } }, select: { id: true } })) {
    throw conflict("Another member already uses this member ID");
  }
}

const ownMemberIds = (auth: { memberId?: string | null; memberIds?: string[] }) => new Set([auth.memberId, ...(auth.memberIds ?? [])].filter(Boolean) as string[]);

router.get("/", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const memberId = typeof req.query.member_id === "string" ? req.query.member_id : undefined;
  // Staff see every transfer; a shareholder sees only the ones they sold or bought.
  const staff = hasAnyRole(auth.roles, ["owner", "staff"]);
  const own = [...ownMemberIds(auth)];
  if (!staff && memberId && !own.includes(memberId)) throw forbidden();
  const rows = await prisma.shareTransfer.findMany({
    where: { ...scope, ...(memberId ? { OR: [{ sellerMemberId: memberId }, { buyerMemberId: memberId }] } : staff ? {} : { OR: [{ sellerMemberId: { in: own } }, { buyerMemberId: { in: own } }] }) },
    include, orderBy: [{ createdAt: "desc" }]
  });
  return ok(res, rows.map(view));
}));

/** A shareholder asks to sell some of their shares; the owner or an admin finds the buyer and completes it. */
router.post("/request", requireRoles("member"), validateBody(shareTransferRequestSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), body = shareTransferRequestSchema.parse(req.body), scope = scopeOf(auth);
  await requireFundProject(scope);
  const memberId = body.member_id ?? auth.memberId;
  if (!memberId || !ownMemberIds(auth).has(memberId)) throw forbidden("You can only sell your own shares");
  const member = await prisma.member.findFirst({ where: { ...scope, id: memberId, status: "active" } });
  if (!member) throw notFound("Your member record was not found");
  if (body.shares > member.shares) throw badRequest(`You hold ${plural(member.shares, "share")}`);
  if (await prisma.shareTransfer.findFirst({ where: { ...scope, sellerMemberId: member.id, status: ShareTransferStatus.Requested } })) {
    throw conflict("You already have a sale request waiting. Withdraw it to ask again.");
  }
  const transfer = await prisma.shareTransfer.create({ data: { ...scope, sellerMemberId: member.id, shares: body.shares, price: body.asking_price ?? null, note: body.note ?? null, requestedById: auth.userId }, include });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "share_transfer.requested", entityType: "share_transfer", entityId: transfer.id, after: json(view(transfer)) } });
  await notifyProjectMembers({ ...scope, actorUserId: auth.userId, roles: ["owner", "admin"], type: ShareTransferNotice.Requested, entityType: "share_transfer", entityId: transfer.id,
    title: "A shareholder wants to sell", body: `${member.name} wants to sell ${plural(body.shares, "share")}${body.asking_price ? ` for Tk ${body.asking_price.toLocaleString("en-IN")}` : ""}. Complete it once you know the buyer.` });
  return created(res, view(transfer));
}));

/**
 * Moves shares from the seller to the buyer. Unpaid installments for those shares stay with the seller or move to the
 * buyer; a fee goes to a project account as income. A new buyer becomes a member. Idempotent by request key.
 */
async function completeTransfer(req: Request, body: CompleteBody, requestId?: string) {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  await requireFundProject(scope);
  if (body.buyer.kind === ShareTransferBuyerKind.New) {
    await assertPersonCapacity(auth.tenantId, { mobile: body.buyer.mobile ?? undefined, email: body.buyer.email });
    await assertMidFree(scope, body.buyer.mid);
  }
  const result = await financialTransaction(async (tx) => {
    const repeat = await tx.shareTransfer.findFirst({ where: { ...scope, requestKey: body.request_key }, include });
    if (repeat) return { transfer: repeat, replay: true };
    const request = requestId ? await tx.shareTransfer.findFirst({ where: { ...scope, id: requestId } }) : null;
    if (requestId && !request) throw notFound("Transfer request not found");
    if (request && request.status !== ShareTransferStatus.Requested) throw conflict("This request was already decided");
    const sellerId = request?.sellerMemberId ?? body.seller_member_id;
    if (!sellerId) throw badRequest("Choose the member who sells");
    const seller = await tx.member.findFirst({ where: { ...scope, id: sellerId } });
    if (!seller || seller.status !== "active") throw badRequest("The seller must be an active member");
    if (body.shares > seller.shares) throw badRequest(`${seller.name} holds ${plural(seller.shares, "share")}`);
    const allShares = body.shares === seller.shares;
    if ((body.dues_to === ShareTransferDues.Buyer || allShares) && await tx.deposit.count({ where: { ...scope, memberId: seller.id, status: { in: [...PENDING_DEPOSITS] } } })) {
      throw conflict(`Approve or reject ${seller.name}'s waiting payments first`);
    }

    let buyer;
    if (body.buyer.kind === ShareTransferBuyerKind.Existing) {
      buyer = await tx.member.findFirst({ where: { ...scope, id: body.buyer.member_id } });
      if (!buyer || buyer.status !== "active") throw badRequest("Choose an active member as the buyer");
      if (buyer.id === seller.id) throw badRequest("The buyer must be someone other than the seller");
    } else {
      const mobile = body.buyer.mobile ?? null, email = body.buyer.email ?? null;
      // A buyer without their own mobile has no login: they are reached through a guardian.
      const login = mobile ? await tenantAccounts(tx).upsert({
        where: { tenantId_mobile: { tenantId: scope.tenantId, mobile } },
        update: email ? { email } : {}, create: { tenantId: scope.tenantId, name: body.buyer.name, mobile, email }
      }) : null;
      buyer = await tx.member.create({ data: {
        ...scope, userId: login?.id ?? null, mid: body.buyer.mid ?? null, name: body.buyer.name, mobile, email, address: body.buyer.address ?? null,
        shares: 0, guardians: guardiansForSave(body.buyer.guardians) ?? []
      } });
      if (login) await tx.projectMembership.upsert({
        where: { projectId_userId_role: { projectId: scope.projectId, userId: login.id, role: "member" } },
        update: { memberId: buyer.id, isActive: true }, create: { ...scope, userId: login.id, memberId: buyer.id, role: "member" }
      });
    }

    // Unpaid installments for the transferred shares, principal only: penalties always stay with the seller.
    let movedDue = 0;
    if (body.dues_to === ShareTransferDues.Buyer) {
      for (const due of await tx.due.findMany({ where: { ...scope, memberId: seller.id } })) {
        const moved = movedDueAmount(Math.max(0, due.amount - due.paidAmount - due.waivedAmount), seller.shares, body.shares);
        if (!moved) continue;
        const kept = { ...due, amount: due.amount - moved }, keptStatus = dueStatusAfterChange(kept);
        await tx.due.update({ where: { id: due.id }, data: { amount: kept.amount, status: keptStatus, paidAt: keptStatus === "paid" ? due.paidAt ?? new Date() : due.paidAt } });
        const held = await tx.due.findUnique({ where: { scheduleId_memberId: { scheduleId: due.scheduleId, memberId: buyer.id } } });
        if (held) {
          const next = { ...held, amount: held.amount + moved };
          await tx.due.update({ where: { id: held.id }, data: { amount: next.amount, status: dueStatusAfterChange(next), paidAt: null } });
        } else {
          const fresh = { amount: moved, paidAmount: 0, waivedAmount: 0, penaltyDue: 0, penaltyPaid: 0, dueDate: due.dueDate };
          await tx.due.create({ data: { ...scope, scheduleId: due.scheduleId, memberId: buyer.id, amount: moved, dueDate: due.dueDate, status: dueStatusAfterChange(fresh) } });
        }
        movedDue += moved;
      }
    }

    await tx.member.update({ where: { id: seller.id }, data: { shares: { decrement: body.shares } } });
    await tx.member.update({ where: { id: buyer.id }, data: { shares: { increment: body.shares } } });
    if (allShares) {
      // Selling every share ends the membership, so the seller's balance must be settled first.
      try { await assertMemberCanExit(scope.tenantId, scope.projectId, seller.id, tx); }
      catch { throw conflict(`${seller.name} still has a balance. Settle it, or let the buyer take the unpaid installments, before transferring every share.`); }
      await assertNoActiveManagementRoles(scope.tenantId, scope.projectId, seller.id, tx);
      await tx.member.update({ where: { id: seller.id }, data: { status: "inactive" } });
      await tx.projectMembership.updateMany({ where: { ...scope, memberId: seller.id, role: "member" }, data: { isActive: false } });
    }

    let feeTransactionId: string | null = null;
    if (body.fee_amount > 0) {
      const account = await tx.account.findFirst({ where: { ...scope, id: body.fee_account_id! } });
      if (!account) throw notFound("Fee account not found");
      const updated = await tx.account.update({ where: { id: account.id }, data: { balance: { increment: body.fee_amount } } });
      const fee = await tx.accountTransaction.create({ data: {
        ...scope, accountId: account.id, direction: "money_in", amount: body.fee_amount, referenceType: "income", referenceId: account.id,
        incomeSource: `${SHARE_TRANSFER_FEE_SOURCE} · ${seller.name} to ${buyer.name}`.slice(0, 120),
        description: `${SHARE_TRANSFER_FEE_SOURCE}: ${plural(body.shares, "share")} from ${seller.name} to ${buyer.name}, paid by the ${body.fee_paid_by}`.slice(0, 300),
        balanceAfter: updated.balance, createdById: auth.userId, occurredOn: day(body.transferred_on)
      } });
      feeTransactionId = fee.id;
    }

    const data = {
      sellerMemberId: seller.id, buyerMemberId: buyer.id, shares: body.shares, price: body.price ?? request?.price ?? null, duesTo: body.dues_to, movedDue,
      feeAmount: body.fee_amount, feePaidBy: body.fee_amount > 0 ? body.fee_paid_by! : null, feeAccountId: body.fee_amount > 0 ? body.fee_account_id! : null, feeTransactionId,
      status: ShareTransferStatus.Completed, note: body.note ?? request?.note ?? null, decidedById: auth.userId, transferredOn: day(body.transferred_on), requestKey: body.request_key
    };
    const transfer = request
      ? await tx.shareTransfer.update({ where: { id: request.id }, data, include })
      : await tx.shareTransfer.create({ data: { ...scope, ...data, requestedById: auth.userId }, include });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "share_transfer.completed", entityType: "share_transfer", entityId: transfer.id, after: json(view(transfer)) } });
    return { transfer, replay: false };
  }, 30000);

  const transfer = result.transfer;
  if (!result.replay && transfer.buyer) {
    const what = plural(transfer.shares, "share");
    await notifyProjectMembers({ ...scope, actorUserId: auth.userId, memberIds: [transfer.sellerMemberId], type: ShareTransferNotice.Completed, entityType: "share_transfer", entityId: transfer.id,
      title: "Your shares were transferred", body: `${what} went to ${transfer.buyer.name}.${transfer.movedDue ? ` Tk ${transfer.movedDue.toLocaleString("en-IN")} of unpaid installments moved with them.` : ""}` });
    await notifyProjectMembers({ ...scope, actorUserId: auth.userId, memberIds: [transfer.buyer.id], type: ShareTransferNotice.Completed, entityType: "share_transfer", entityId: transfer.id,
      title: "Shares transferred to you", body: `${what} from ${transfer.seller.name} are now in your name.` });
  }
  return view(transfer);
}

router.post("/", requireRoles("admin"), validateBody(shareTransferCompleteSchema), asyncHandler(async (req, res) => {
  const body = shareTransferCompleteSchema.parse(req.body);
  if (!body.seller_member_id) throw badRequest("Choose the member who sells");
  return created(res, await completeTransfer(req, body));
}));

router.post("/:id/complete", requireRoles("admin"), validateParams(idParamSchema), validateBody(shareTransferCompleteSchema), asyncHandler(async (req, res) => {
  return ok(res, await completeTransfer(req, shareTransferCompleteSchema.parse(req.body), String(req.params.id)));
}));

router.post("/:id/reject", requireRoles("admin"), validateParams(idParamSchema), validateBody(shareTransferRejectSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = shareTransferRejectSchema.parse(req.body);
  const request = await prisma.shareTransfer.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!request) throw notFound("Transfer request not found");
  if (request.status !== ShareTransferStatus.Requested) throw conflict("This request was already decided");
  const transfer = await prisma.shareTransfer.update({ where: { id: request.id }, data: { status: ShareTransferStatus.Rejected, decisionNote: body.reason, decidedById: auth.userId }, include });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "share_transfer.rejected", entityType: "share_transfer", entityId: transfer.id, after: { reason: body.reason } } });
  await notifyProjectMembers({ ...scope, actorUserId: auth.userId, memberIds: [transfer.sellerMemberId], type: ShareTransferNotice.Rejected, entityType: "share_transfer", entityId: transfer.id,
    title: "Share sale request declined", body: `Your request to sell ${plural(transfer.shares, "share")} was declined: ${body.reason}` });
  return ok(res, view(transfer));
}));

/** The shareholder who asked, or the owner or an admin, withdraws a waiting request. */
router.post("/:id/cancel", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  const request = await prisma.shareTransfer.findFirst({ where: { ...scope, id: String(req.params.id) } });
  if (!request) throw notFound("Transfer request not found");
  if (request.status !== ShareTransferStatus.Requested) throw conflict("Only a waiting request can be withdrawn");
  if (!isManager(auth.roles) && !ownMemberIds(auth).has(request.sellerMemberId)) throw forbidden("Only the seller, the owner or an admin can withdraw this request");
  const transfer = await prisma.shareTransfer.update({ where: { id: request.id }, data: { status: ShareTransferStatus.Cancelled, decidedById: auth.userId }, include });
  await prisma.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "share_transfer.cancelled", entityType: "share_transfer", entityId: transfer.id, after: {} } });
  return ok(res, view(transfer));
}));

/** Records a transfer from before the project used Fund Nesta. The buyer already holds the shares; nothing is moved. */
router.post("/past", requireRoles("admin"), validateBody(pastShareTransferSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), body = pastShareTransferSchema.parse(req.body);
  await requireFundProject(scope);
  const transfer = await financialTransaction(async (tx) => {
    const repeat = await tx.shareTransfer.findFirst({ where: { ...scope, requestKey: body.request_key }, include });
    if (repeat) return repeat;
    const buyer = await tx.member.findFirst({ where: { ...scope, id: body.buyer_member_id } });
    if (!buyer) throw notFound("Buyer not found");
    if (body.shares > buyer.shares) throw badRequest(`${buyer.name} holds ${plural(buyer.shares, "share")}`);
    let sellerId: string;
    if ("member_id" in body.seller) {
      const seller = await tx.member.findFirst({ where: { ...scope, id: body.seller.member_id } });
      if (!seller) throw notFound("Seller not found");
      if (seller.id === buyer.id) throw badRequest("The buyer must be someone other than the seller");
      sellerId = seller.id;
    } else {
      // A former owner is kept as an inactive member with no shares, so the history has a name.
      await assertMidFree(scope, body.seller.former_owner.mid, tx);
      const former = await tx.member.create({ data: { ...scope, name: body.seller.former_owner.name, mid: body.seller.former_owner.mid ?? null, mobile: null, shares: 0, status: "inactive", guardians: [] } });
      sellerId = former.id;
    }
    const row = await tx.shareTransfer.create({ data: {
      ...scope, status: ShareTransferStatus.Completed, pastRecord: true, sellerMemberId: sellerId, buyerMemberId: buyer.id, shares: body.shares,
      transferredOn: body.transferred_on ? day(body.transferred_on) : null, note: body.note ?? null, requestedById: auth.userId, decidedById: auth.userId, requestKey: body.request_key
    }, include });
    await tx.activity.create({ data: { ...scope, actorUserId: auth.userId, action: "share_transfer.past_recorded", entityType: "share_transfer", entityId: row.id, after: json(view(row)) } });
    return row;
  });
  return created(res, view(transfer));
}));

export { router as shareTransfersRouter };
