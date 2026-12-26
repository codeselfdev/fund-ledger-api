import { z } from "zod";
import { dhakaToday, isCalendarDate } from "../expenses/expense-input.js";
import { memberGuardiansSchema, optionalMemberMobile } from "./member-contact.js";

/** A shareholder in a fund project selling some or all of their shares. */
export enum ShareTransferStatus { Requested = "requested", Completed = "completed", Rejected = "rejected", Cancelled = "cancelled" }
/** Who keeps the unpaid installments that belong to the transferred shares. */
export enum ShareTransferDues { Seller = "seller", Buyer = "buyer" }
export enum ShareTransferFeePayer { Seller = "seller", Buyer = "buyer" }
export enum ShareTransferBuyerKind { Existing = "existing", New = "new" }
export enum ShareTransferNotice {
  Requested = "share_transfer.requested",
  Completed = "share_transfer.completed",
  Rejected = "share_transfer.rejected"
}

/** How a transfer fee shows in the income list. */
export const SHARE_TRANSFER_FEE_SOURCE = "Share transfer fee";
const MAX_MONEY = 2147483647;
const money = z.number().int().min(0).max(MAX_MONEY);
const shareCount = z.number().int().min(1).max(10000);
const note = z.preprocess((value) => typeof value === "string" && !value.trim() ? undefined : value, z.string().trim().max(500).optional());
const pastDate = z.string().refine(isCalendarDate, "Use a valid YYYY-MM-DD date").refine((value) => value <= dhakaToday(), "The date cannot be in the future");

/** A shareholder asks to sell; the owner or an admin finds the buyer and completes it. */
export const shareTransferRequestSchema = z.object({
  member_id: z.string().min(1).optional(),
  shares: shareCount,
  asking_price: money.optional(),
  note
});

/** A buyer already in the project, or a new person who becomes a member. */
const buyerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(ShareTransferBuyerKind.Existing), member_id: z.string().min(1) }),
  z.object({
    kind: z.literal(ShareTransferBuyerKind.New),
    name: z.string().trim().min(2).max(150),
    mobile: optionalMemberMobile,
    mid: z.preprocess((value) => typeof value === "string" && !value.trim() ? undefined : value, z.string().trim().min(1).max(100).optional()),
    email: z.preprocess((value) => typeof value === "string" && !value.trim() ? undefined : value, z.string().trim().email().optional()),
    address: note,
    guardians: memberGuardiansSchema.optional()
  })
]);

export const shareTransferCompleteSchema = z.object({
  seller_member_id: z.string().min(1).optional(),
  shares: shareCount,
  buyer: buyerSchema,
  dues_to: z.nativeEnum(ShareTransferDues).default(ShareTransferDues.Seller),
  price: money.optional(),
  fee_amount: money.default(0),
  fee_paid_by: z.nativeEnum(ShareTransferFeePayer).optional(),
  fee_account_id: z.string().min(1).optional(),
  transferred_on: pastDate,
  note,
  request_key: z.string().uuid()
}).refine((value) => !value.fee_amount || (!!value.fee_account_id && !!value.fee_paid_by), {
  message: "Choose the account the fee goes to and who pays it", path: ["fee_account_id"]
}).refine((value) => value.buyer.kind !== ShareTransferBuyerKind.New || !!value.buyer.mobile || !!value.buyer.guardians?.length, {
  message: "Add the buyer's mobile, or a guardian who can be reached for them", path: ["buyer"]
});

/** A transfer from before the project used Fund Nesta: the buyer already holds the shares. */
export const pastShareTransferSchema = z.object({
  seller: z.union([
    z.object({ member_id: z.string().min(1) }),
    z.object({ former_owner: z.object({ name: z.string().trim().min(2).max(150), mid: z.string().trim().min(1).max(100).optional() }) })
  ]),
  buyer_member_id: z.string().min(1),
  shares: shareCount,
  transferred_on: pastDate.optional(),
  note,
  request_key: z.string().uuid()
});

export const shareTransferRejectSchema = z.object({ reason: z.string().trim().min(3).max(500) });

/** The unpaid installment amount that goes with `shares` of a holding of `held` shares: principal only, rounded down. */
export function movedDueAmount(outstandingPrincipal: number, held: number, shares: number) {
  if (held <= 0 || shares <= 0 || outstandingPrincipal <= 0) return 0;
  return shares >= held ? outstandingPrincipal : Math.floor(outstandingPrincipal * shares / held);
}

/** A due's status after its amount changed. */
export function dueStatusAfterChange(due: { amount: number; paidAmount: number; waivedAmount: number; penaltyDue: number; penaltyPaid: number; dueDate: Date }, now = new Date()) {
  if (due.paidAmount + due.waivedAmount >= due.amount && due.penaltyPaid >= due.penaltyDue) return "paid" as const;
  if (due.paidAmount > 0 || due.penaltyPaid > 0) return "partial" as const;
  return due.dueDate.getTime() > now.getTime() ? "upcoming" as const : "due" as const;
}

export const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
