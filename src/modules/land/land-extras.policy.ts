import { createHash } from "node:crypto";
import { z } from "zod";
import { dateSchema } from "../accounting/workflow.js";
import { MAX_MONEY } from "./land.policy.js";

const money = z.number().int().nonnegative().max(MAX_MONEY);
const text = (max: number) => z.string().trim().max(max);
const shares = z.number().int().positive().max(10_000_000);

/* ───────────── Stake transfers: an investor handing shares and investment to someone else ───────────── */

export enum TransferStatus { Requested = "requested", Completed = "completed", Rejected = "rejected", Cancelled = "cancelled" }
export enum TransferBuyerKind { Existing = "existing", New = "new" }
export enum TransferFeePayer { Seller = "seller", Buyer = "buyer" }
/** Where the transfer fee shows in the books: project income, so it counts toward investors' profit. */
export const TRANSFER_FEE_SOURCE = "Stake transfer fee";

/** An investor asks to sell some or all of their shares. The owner or an admin finds or approves the buyer. */
export const transferRequestSchema = z.object({
  /** Which of the person's investor records sells, when they hold more than one. */
  member_id: z.string().min(1).optional(),
  shares,
  asking_price: money.optional(),
  note: text(500).optional()
}).strict();

const buyerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal(TransferBuyerKind.Existing), member_id: z.string().min(1) }).strict(),
  z.object({
    kind: z.literal(TransferBuyerKind.New),
    name: text(120).min(2),
    mobile: text(30).min(6),
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    address: text(300).optional()
  }).strict()
]);

/** The owner or an admin completes a transfer: who buys, how much investment moves, the price and the fee. */
export const transferCompleteSchema = z.object({
  seller_member_id: z.string().min(1).optional(),
  shares,
  invested_amount: money,
  price: money.optional(),
  buyer: buyerSchema,
  fee_amount: money.default(0),
  fee_paid_by: z.nativeEnum(TransferFeePayer).optional(),
  fee_account_id: z.string().min(1).optional(),
  transferred_on: dateSchema,
  note: text(500).optional(),
  request_key: z.string().uuid()
}).strict()
  .refine((value) => value.fee_amount === 0 || (!!value.fee_account_id && !!value.fee_paid_by), { message: "Choose who pays the fee and the account it goes to", path: ["fee_account_id"] });

export const transferRejectSchema = z.object({ reason: text(500).min(2) }).strict();

/** Each investor's investment after completed transfers: the seller gives, the buyer gets. */
export function transferredBalances(rows: ReadonlyArray<{ sellerMemberId: string; buyerMemberId: string | null; investedAmount: number | null }>) {
  const moved = new Map<string, number>();
  for (const row of rows) {
    const amount = row.investedAmount ?? 0;
    if (!row.buyerMemberId || amount === 0) continue;
    moved.set(row.sellerMemberId, (moved.get(row.sellerMemberId) ?? 0) - amount);
    moved.set(row.buyerMemberId, (moved.get(row.buyerMemberId) ?? 0) + amount);
  }
  return moved;
}

/** The part of a seller's investment that goes with the shares they hand over, in whole taka. */
export function proportionalInvestment(invested: number, heldShares: number, transferShares: number) {
  if (heldShares <= 0 || invested <= 0) return 0;
  return Math.floor((invested * Math.min(transferShares, heldShares)) / heldShares);
}

/** A suggested fee: a percent of the price, in whole taka. */
export function suggestedFee(price: number, percent: number | undefined) {
  if (!percent || percent <= 0 || price <= 0) return 0;
  return Math.round((price * percent) / 100);
}

/* ───────────── Units, the lottery and handover ───────────── */

const unitLabel = text(40).min(1);
export const unitsCreateSchema = z.object({
  category_id: z.string().min(1),
  labels: z.array(unitLabel).min(1).max(500).refine((labels) => new Set(labels.map((label) => label.toLowerCase())).size === labels.length, "Each unit label once"),
  floor: text(40).optional(),
  size_sqft: z.number().int().positive().max(10_000_000).optional()
}).strict();

export const unitUpdateSchema = z.object({
  label: unitLabel.optional(),
  floor: text(40).nullable().optional(),
  size_sqft: z.number().int().positive().max(10_000_000).nullable().optional()
}).strict().refine((value) => Object.keys(value).length > 0, "Change at least one field");

export const handoverSchema = z.object({ handed_over_on: dateSchema, note: text(300).optional() }).strict();
export const drawCreateSchema = z.object({ category_id: z.string().min(1) }).strict();

/** Labels in a run: prefix plus numbers, zero-padded to the widest number ("Shop G-" 1..12 → "Shop G-01" … "Shop G-12"). */
export function unitRange(prefix: string, from: number, to: number) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to - from >= 500) return [];
  const width = String(to).length;
  return Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${String(from + i).padStart(width, "0")}`);
}

/** Natural order for unit labels: "Flat 2B" before "Flat 10A". */
export const byUnitLabel = (a: { sortOrder: number; label: string }, b: { sortOrder: number; label: string }) =>
  a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, "en", { numeric: true, sensitivity: "base" });

/** Repeatable random numbers from a seed: SHA-256 of seed and a counter. */
function seededRandom(seed: string) {
  let counter = 0, pool: number[] = [];
  return () => {
    if (!pool.length) {
      const digest = createHash("sha256").update(`${seed}:${counter++}`).digest();
      pool = Array.from({ length: 8 }, (_, i) => digest.readUInt32BE(i * 4));
    }
    return pool.shift()! / 2 ** 32;
  };
}

/** Fisher–Yates shuffle driven by the seed, so the same seed and list always give the same order. */
export function seededShuffle<T>(items: readonly T[], seed: string): T[] {
  const random = seededRandom(seed), out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export type DrawEntry = { sale_id: string; buyer: string; tickets: number };
export type DrawUnit = { id: string; label: string };
/**
 * The lottery: one ticket per share still without a unit. Tickets are shuffled by the seed and the free units,
 * in label order, go to the tickets in that order. Anyone with the seed and the entries gets the same result.
 */
export function drawUnits(input: { seed: string; entries: readonly DrawEntry[]; units: readonly DrawUnit[] }) {
  const tickets = input.entries.flatMap((entry) => Array.from({ length: Math.max(0, entry.tickets) }, () => entry.sale_id));
  const order = seededShuffle(tickets, input.seed);
  const results = input.units.slice(0, order.length).map((unit, i) => ({ unit_id: unit.id, label: unit.label, sale_id: order[i]! }));
  const placed = new Map<string, number>();
  for (const row of results) placed.set(row.sale_id, (placed.get(row.sale_id) ?? 0) + 1);
  const waiting = input.entries.map((entry) => ({ sale_id: entry.sale_id, buyer: entry.buyer, left: entry.tickets - (placed.get(entry.sale_id) ?? 0) })).filter((row) => row.left > 0);
  return { results, waiting };
}
