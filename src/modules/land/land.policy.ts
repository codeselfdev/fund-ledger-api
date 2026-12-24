import { z } from "zod";
import { dateSchema } from "../accounting/workflow.js";

/** Largest whole-taka amount a single ledger row can hold. */
export const MAX_MONEY = 2147483647;
const money = z.number().int().nonnegative().max(MAX_MONEY);
const positiveMoney = z.number().int().positive().max(MAX_MONEY);
const text = (max: number) => z.string().trim().max(max);

export const LAND_PLANNED_USES = ["residential", "hotel", "market", "commercial", "mixed", "plots", "other"] as const;
export const LAND_AREA_UNITS = ["decimal", "katha", "bigha", "acre", "sqft"] as const;
export const LAND_STAGE_STATUSES = ["not_started", "in_progress", "done", "skipped"] as const;
export const LAND_SPLIT_METHODS = ["custom", "ownership", "equal"] as const;
export const LAND_LINK_ENTRY_TYPES = ["expense", "income", "schedule"] as const;
export const LAND_LINK_PURPOSES = ["general", "land_price"] as const;
export const LAND_DOCUMENT_ENTRY_TYPES = ["expense", "income", "deposit"] as const;
export const LAND_DOCUMENT_CATEGORIES = [
  "deed", "sale_agreement", "mutation_khatian", "survey_map", "soil_test", "concept_plan",
  "architectural_drawing", "structural_drawing", "rajuk_approval", "legal", "receipt", "share_certificate", "other"
] as const;

/** The usual journey of a group land project, from booking to handover. Admins can add more. */
export const DEFAULT_LAND_STAGES: ReadonlyArray<{ key: string; title: string }> = [
  { key: "land_booking", title: "Land booking and agreement" },
  { key: "land_development", title: "Land development and boundary" },
  { key: "survey_soil_test", title: "Survey and soil test" },
  { key: "concept_plan", title: "Concept plan (hotel, market, residential)" },
  { key: "architectural_design", title: "Architectural plan and drawings" },
  { key: "structural_design", title: "Structural plan" },
  { key: "rajuk_approval", title: "RAJUK or authority approval" },
  { key: "legal_registration", title: "Legal work, lawyer fees and registration" },
  { key: "share_launch", title: "Share launch and sales" },
  { key: "land_payment", title: "Pay the land seller's balance" },
  { key: "handover", title: "Handover and profit sharing" }
];

export const landSettingsSchema = z.object({
  land_name: text(150).optional(),
  location: text(300).optional(),
  mouza: text(120).optional(),
  dag_numbers: text(200).optional(),
  khatian: text(200).optional(),
  area: z.number().positive().max(1_000_000_000).optional(),
  area_unit: z.enum(LAND_AREA_UNITS).default("decimal"),
  seller_name: text(150).optional(),
  seller_mobile: text(30).optional(),
  agreed_price: money.optional(),
  booking_date: dateSchema.optional(),
  planned_uses: z.array(z.enum(LAND_PLANNED_USES)).max(LAND_PLANNED_USES.length).default([])
    .refine((uses) => new Set(uses).size === uses.length, "Choose each planned use once"),
  sale_total_shares: z.number().int().positive().max(10_000_000).optional(),
  sale_price_per_share: positiveMoney.optional(),
  sale_launch_date: dateSchema.optional()
}).strict();
export type LandSettings = z.infer<typeof landSettingsSchema>;

/** Stored settings are read leniently so an older or partial record never breaks a screen. */
export function landSettings(raw: unknown): LandSettings {
  const parsed = landSettingsSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const fallback: Record<string, unknown> = {};
  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const field = (landSettingsSchema.shape as Record<string, z.ZodTypeAny>)[key];
      if (field && field.safeParse(value).success) fallback[key] = value;
    }
  }
  return landSettingsSchema.parse(fallback);
}

export const stageCreateSchema = z.object({
  title: text(150).min(2),
  budget: money.default(0),
  notes: text(1000).optional()
}).strict();

export const stageUpdateSchema = z.object({
  title: text(150).min(2).optional(),
  status: z.enum(LAND_STAGE_STATUSES).optional(),
  budget: money.optional(),
  notes: text(1000).nullable().optional(),
  started_on: dateSchema.nullable().optional(),
  completed_on: dateSchema.nullable().optional(),
  sort_order: z.number().int().min(0).max(10_000).optional()
}).strict().refine((value) => Object.keys(value).length > 0, "Nothing to change");

export const callCreateSchema = z.object({
  name: text(120).min(2),
  stage_id: z.string().min(1).nullable().optional(),
  due_date: dateSchema,
  split_method: z.enum(LAND_SPLIT_METHODS),
  /** The amount to share out for ownership and equal splits. */
  total_amount: positiveMoney.optional(),
  /** Each member's own amount for a custom call. */
  amounts: z.array(z.object({ member_id: z.string().min(1), amount: money })).max(5000).optional()
}).strict().superRefine((value, ctx) => {
  if (value.split_method === "custom") {
    if (!value.amounts?.some((row) => row.amount > 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["amounts"], message: "Enter an amount for at least one member" });
  } else if (!value.total_amount) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["total_amount"], message: "Enter the total amount to share out" });
  }
});

export const linkSchema = z.object({
  entry_type: z.enum(LAND_LINK_ENTRY_TYPES),
  entry_id: z.string().min(1),
  stage_id: z.string().min(1).nullable(),
  purpose: z.enum(LAND_LINK_PURPOSES).default("general")
}).strict().refine((value) => value.purpose !== "land_price" || value.entry_type === "expense", { message: "Only an expense can be a land price payment", path: ["purpose"] });

export const saleCreateSchema = z.object({
  buyer_name: text(150).min(2),
  buyer_mobile: text(30).optional(),
  shares: z.number().int().positive().max(10_000_000),
  price_per_share: positiveMoney,
  sale_date: dateSchema,
  note: text(500).optional()
}).strict().refine((value) => value.shares * value.price_per_share <= MAX_MONEY, { message: "The sale total is larger than the supported amount", path: ["price_per_share"] });

export const saleUpdateSchema = z.object({
  status: z.literal("cancelled")
}).strict();

export const salePaymentSchema = z.object({
  account_id: z.string().min(1),
  amount: positiveMoney,
  payment_date: dateSchema,
  note: text(500).optional(),
  file_id: z.string().min(1).optional(),
  request_key: z.string().uuid()
}).strict();

export const documentCreateSchema = z.object({
  file_id: z.string().min(1),
  title: text(150).min(2),
  category: z.enum(LAND_DOCUMENT_CATEGORIES).default("other"),
  stage_id: z.string().min(1).nullable().optional(),
  entry_type: z.enum(LAND_DOCUMENT_ENTRY_TYPES).optional(),
  entry_id: z.string().min(1).optional(),
  document_date: dateSchema.optional(),
  note: text(500).optional()
}).strict().refine((value) => !value.entry_type === !value.entry_id, { message: "Choose both the transaction type and the transaction", path: ["entry_id"] });

export const documentQuerySchema = z.object({
  category: z.enum(LAND_DOCUMENT_CATEGORIES).optional(),
  stage_id: z.string().min(1).optional(),
  entry_type: z.enum(LAND_DOCUMENT_ENTRY_TYPES).optional(),
  entry_id: z.string().min(1).optional()
});

/**
 * Shares a call's total between members. Ownership splits follow each member's shares and
 * equal splits give everyone the same weight. Whole taka are kept: remainders go to the
 * largest fractions first (then member order), so the parts always add up to the total.
 */
export function splitContribution(total: number, members: ReadonlyArray<{ id: string; shares: number }>, method: "ownership" | "equal") {
  if (!Number.isSafeInteger(total) || total <= 0) throw new RangeError("total must be a positive whole number");
  const weighted = members.map((member, index) => ({ id: member.id, index, weight: method === "equal" ? 1 : Math.max(0, member.shares) })).filter((row) => row.weight > 0);
  const weightTotal = weighted.reduce((sum, row) => sum + row.weight, 0);
  if (weightTotal === 0) return [];
  const rows = weighted.map((row) => {
    const exact = (total * row.weight) / weightTotal;
    const amount = Math.floor(exact);
    return { ...row, amount, fraction: exact - amount };
  });
  let left = total - rows.reduce((sum, row) => sum + row.amount, 0);
  for (const row of [...rows].sort((a, b) => b.fraction - a.fraction || a.index - b.index)) {
    if (left <= 0) break;
    row.amount += 1;
    left -= 1;
  }
  return rows.map((row) => ({ memberId: row.id, amount: row.amount })).filter((row) => row.amount > 0);
}

export interface LandTotals {
  agreedPrice: number;
  landPricePaid: number;
  landPricePending: number;
  contributionsCalled: number;
  contributionsPaid: number;
  advanceHeld: number;
  expensesPaid: number;
  expensesPending: number;
  otherIncome: number;
  saleTotalShares: number;
  salePricePerShare: number;
  sharesSold: number;
  saleValue: number;
  saleCollected: number;
  cashBalance: number;
}

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/** Headline figures for the land project overview. Every input is whole taka. */
export function landSummary(t: LandTotals) {
  const landRemaining = Math.max(0, t.agreedPrice - t.landPricePaid);
  const plannedSaleValue = t.saleTotalShares > 0 && t.salePricePerShare > 0 ? t.saleTotalShares * t.salePricePerShare : 0;
  const unsoldShares = Math.max(0, t.saleTotalShares - t.sharesSold);
  const expectedSaleValue = t.saleValue + unsoldShares * t.salePricePerShare;
  // Land paid through expenses is already inside expensesPaid/expensesPending.
  const totalCost = t.expensesPaid + t.expensesPending + landRemaining;
  return {
    land_price: {
      agreed: t.agreedPrice,
      paid: t.landPricePaid,
      awaiting_payment: t.landPricePending,
      remaining: landRemaining,
      paid_percent: percent(t.landPricePaid, t.agreedPrice)
    },
    contributions: {
      called: t.contributionsCalled,
      paid: t.contributionsPaid,
      outstanding: Math.max(0, t.contributionsCalled - t.contributionsPaid),
      advance_held: t.advanceHeld,
      paid_percent: percent(t.contributionsPaid, t.contributionsCalled)
    },
    share_sale: {
      total_shares: t.saleTotalShares,
      price_per_share: t.salePricePerShare,
      planned_value: plannedSaleValue,
      sold_shares: t.sharesSold,
      available_shares: unsoldShares,
      sold_value: t.saleValue,
      collected: t.saleCollected,
      receivable: Math.max(0, t.saleValue - t.saleCollected),
      sold_percent: percent(t.sharesSold, t.saleTotalShares)
    },
    money: {
      cash_balance: t.cashBalance,
      expenses_paid: t.expensesPaid,
      expenses_pending: t.expensesPending,
      other_income: t.otherIncome,
      total_cost: totalCost,
      expected_sale_value: expectedSaleValue,
      projected_surplus: expectedSaleValue - totalCost
    }
  };
}

/** Each member's place in the group: agreed shares and what they have actually paid in. */
export function memberPositions(members: ReadonlyArray<{ id: string; name: string; shares: number; called: number; paid: number; advance: number }>) {
  const totalShares = members.reduce((sum, member) => sum + Math.max(0, member.shares), 0);
  const totalPaid = members.reduce((sum, member) => sum + member.paid + member.advance, 0);
  return members.map((member) => ({
    member_id: member.id,
    name: member.name,
    shares: member.shares,
    ownership_percent: percent(Math.max(0, member.shares), totalShares),
    called: member.called,
    paid: member.paid,
    advance: member.advance,
    outstanding: Math.max(0, member.called - member.paid),
    contributed: member.paid + member.advance,
    contribution_percent: percent(member.paid + member.advance, totalPaid)
  }));
}
