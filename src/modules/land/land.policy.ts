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
  sale_launch_date: dateSchema.optional(),
  /** The fund project share buyers join. Set only by the share-project action; saving land details keeps it. */
  share_project_id: z.string().min(1).max(64).optional()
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

/** Dated price rises for a category, e.g. early buyers pay less. Each date once; kept in date order. */
export const priceStepsSchema = z.array(z.object({ starts_on: dateSchema, price: positiveMoney }).strict()).max(24)
  .refine((steps) => new Set(steps.map((step) => step.starts_on)).size === steps.length, "Use each date once")
  .transform((steps) => [...steps].sort((a, b) => a.starts_on.localeCompare(b.starts_on)));
export type PriceStep = { starts_on: string; price: number };

/** Stored steps, read leniently: anything malformed is left out. */
export function priceSteps(raw: unknown): PriceStep[] {
  const parsed = priceStepsSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}
/** The price per share on a date: the latest step that has started, otherwise the asking price. */
export function priceOn(category: { askingPrice: number; priceSteps?: unknown }, date: string) {
  return priceSteps(category.priceSteps).filter((step) => step.starts_on <= date).at(-1)?.price ?? category.askingPrice;
}
/** The next price rise after a date, if any. */
export function nextPrice(category: { priceSteps?: unknown }, date: string) {
  return priceSteps(category.priceSteps).find((step) => step.starts_on > date) ?? null;
}
const highestPrice = (asking: number, steps: PriceStep[] = []) => Math.max(asking, ...steps.map((step) => step.price));

export const categoryCreateSchema = z.object({
  name: text(80).min(2),
  description: text(500).optional(),
  shares_for_sale: z.number().int().positive().max(1_000_000),
  asking_price: positiveMoney,
  price_steps: priceStepsSchema.optional(),
  sort_order: z.number().int().min(0).max(100_000).optional()
}).strict().refine((value) => value.shares_for_sale * highestPrice(value.asking_price, value.price_steps) <= MAX_MONEY, { message: "Shares times the asking price is larger than the supported amount", path: ["asking_price"] });

export const categoryUpdateSchema = z.object({
  name: text(80).min(2).optional(),
  description: text(500).nullable().optional(),
  shares_for_sale: z.number().int().positive().max(1_000_000).optional(),
  asking_price: positiveMoney.optional(),
  price_steps: priceStepsSchema.optional(),
  sort_order: z.number().int().min(0).max(100_000).optional(),
  is_active: z.boolean().optional()
}).strict().refine((value) => Object.keys(value).length > 0, { message: "Nothing to change" });
export { highestPrice };

const planRowSchema = z.object({ label: text(60).min(1), due_date: dateSchema, amount: positiveMoney }).strict();

export const saleCreateSchema = z.object({
  category_id: z.string().min(1).optional(),
  /** An investor taking shares in their own name, at no cost. Their name and contact come from their investor record. */
  investor_member_id: z.string().min(1).optional(),
  buyer_name: text(150).min(2).optional(),
  buyer_mobile: text(30).optional(),
  buyer_email: z.string().trim().toLowerCase().email().max(150).optional(),
  buyer_address: text(300).optional(),
  shares: z.number().int().positive().max(10_000_000),
  price_per_share: money,
  sale_date: dateSchema,
  /** The buyer's payment plan: down payment first, then installments. Left out, the full price is due on the sale date. */
  plan: z.array(planRowSchema).min(1).max(240).optional(),
  note: text(500).optional()
}).strict()
  .refine((value) => value.investor_member_id || value.buyer_name, { message: "Enter the buyer's name", path: ["buyer_name"] })
  .refine((value) => value.investor_member_id ? value.price_per_share === 0 && !value.plan : value.price_per_share > 0, { message: "An investor takes shares free, with no price or plan; any other buyer pays a price", path: ["price_per_share"] })
  .refine((value) => value.shares * value.price_per_share <= MAX_MONEY, { message: "The sale total is larger than the supported amount", path: ["price_per_share"] })
  .refine((value) => !value.plan || value.plan.reduce((sum, row) => sum + row.amount, 0) === value.shares * value.price_per_share, { message: "The payment plan must add up to the sale total", path: ["plan"] })
  .refine((value) => !value.plan || value.plan.every((row, i) => i === 0 || row.due_date >= value.plan![i - 1]!.due_date), { message: "Put the payment plan in date order", path: ["plan"] })
  .refine((value) => !value.plan || value.plan[0]!.due_date >= value.sale_date, { message: "The first payment cannot be due before the sale date", path: ["plan"] });

export const saleUpdateSchema = z.union([
  z.object({ status: z.literal("cancelled") }).strict(),
  z.object({
    buyer_name: text(150).min(2).optional(),
    buyer_mobile: text(30).nullable().optional(),
    buyer_email: z.string().trim().toLowerCase().email().max(150).nullable().optional(),
    buyer_address: text(300).nullable().optional(),
    note: text(500).nullable().optional()
  }).strict().refine((value) => Object.keys(value).length > 0, { message: "Nothing to change" })
]);

/** Where a buyer's payment plan stands. */
export enum SaleDueStatus { Paid = "paid", Overdue = "overdue", Due = "due", Upcoming = "upcoming" }

export enum SalePlanLabel { DownPayment = "Down payment", FullPrice = "Full price" }

/** Adds whole months to a YYYY-MM-DD date, keeping the day where the month allows (31 Jan + 1 month = 28/29 Feb). */
export function addMonthsToDate(value: string, months: number) {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/**
 * A buyer's payment plan: an optional down payment on the sale date, then equal installments
 * every few months. Whole taka; the last installment takes any remainder so the plan adds up.
 */
export function buildSalePlan(input: { total: number; saleDate: string; downPayment: number; installments: number; everyMonths: number; firstDueDate: string }) {
  const { total, saleDate, installments, everyMonths, firstDueDate } = input;
  const down = Math.min(Math.max(0, Math.round(input.downPayment)), total);
  if (installments <= 0 || down === total) return [{ label: down > 0 && down < total ? SalePlanLabel.DownPayment : SalePlanLabel.FullPrice, due_date: saleDate, amount: total }];
  const rest = total - down, each = Math.floor(rest / installments);
  const rows: Array<{ label: string; due_date: string; amount: number }> = down > 0 ? [{ label: SalePlanLabel.DownPayment, due_date: saleDate, amount: down }] : [];
  for (let i = 0; i < installments; i++) {
    rows.push({ label: `Installment ${i + 1}`, due_date: addMonthsToDate(firstDueDate, i * everyMonths), amount: i === installments - 1 ? rest - each * (installments - 1) : each });
  }
  return rows.filter((row) => row.amount > 0);
}

/**
 * Spreads what a buyer has paid over their plan in due-date order, oldest first.
 * Returns each row's paid and remaining amounts and status, and what is due now.
 */
export function salePlanStatus(plan: ReadonlyArray<{ id?: string; label: string; due_date: string; amount: number }>, collected: number, today: string) {
  let left = Math.max(0, collected);
  const rows = plan.map((row) => {
    const paid = Math.min(row.amount, left);
    left -= paid;
    const remaining = row.amount - paid;
    const status = remaining === 0 ? SaleDueStatus.Paid : row.due_date < today ? SaleDueStatus.Overdue : row.due_date === today ? SaleDueStatus.Due : SaleDueStatus.Upcoming;
    return { ...row, paid, remaining, status };
  });
  const next = rows.find((row) => row.remaining > 0) ?? null;
  return {
    rows,
    due_now: rows.filter((row) => row.due_date <= today).reduce((sum, row) => sum + row.remaining, 0),
    overdue: rows.filter((row) => row.status === SaleDueStatus.Overdue).reduce((sum, row) => sum + row.remaining, 0),
    next_due: next ? { label: next.label, due_date: next.due_date, amount: next.remaining } : null
  };
}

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
  /** Files the document under a share buyer (agreement, ID copy, allotment letter...). */
  sale_id: z.string().min(1).optional(),
  entry_type: z.enum(LAND_DOCUMENT_ENTRY_TYPES).optional(),
  entry_id: z.string().min(1).optional(),
  document_date: dateSchema.optional(),
  note: text(500).optional()
}).strict().refine((value) => !value.entry_type === !value.entry_id, { message: "Choose both the transaction type and the transaction", path: ["entry_id"] });

export const documentQuerySchema = z.object({
  category: z.enum(LAND_DOCUMENT_CATEGORIES).optional(),
  stage_id: z.string().min(1).optional(),
  entry_type: z.enum(LAND_DOCUMENT_ENTRY_TYPES).optional(),
  entry_id: z.string().min(1).optional(),
  sale_id: z.string().min(1).optional()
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
  /** Set when the project sells shares by category; replaces the single total and price. */
  categoryPlan?: { totalShares: number; plannedValue: number; unsoldValue: number } | null;
  /** Shares investors took in their own name, free: sold, but bringing in no money. */
  freeShares?: number;
}

const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/** Headline figures for the land project overview. Every input is whole taka. */
export function landSummary(t: LandTotals) {
  const landRemaining = Math.max(0, t.agreedPrice - t.landPricePaid);
  const plan = t.categoryPlan, totalShares = plan ? plan.totalShares : t.saleTotalShares;
  const plannedSaleValue = plan ? plan.plannedValue : t.saleTotalShares > 0 && t.salePricePerShare > 0 ? t.saleTotalShares * t.salePricePerShare : 0;
  const unsoldShares = Math.max(0, totalShares - t.sharesSold);
  const expectedSaleValue = t.saleValue + (plan ? plan.unsoldValue : unsoldShares * t.salePricePerShare);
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
      total_shares: totalShares,
      price_per_share: plan ? 0 : t.salePricePerShare,
      by_category: Boolean(plan),
      planned_value: plannedSaleValue,
      sold_shares: t.sharesSold,
      available_shares: unsoldShares,
      sold_value: t.saleValue,
      collected: t.saleCollected,
      receivable: Math.max(0, t.saleValue - t.saleCollected),
      sold_percent: percent(t.sharesSold, totalShares),
      free_shares: t.freeShares ?? 0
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
/** transferred: investment received (+) or handed over (−) in completed stake transfers. */
/**
 * An investor's holding is a stake: their stake parts out of every active investor's parts. "Shares" are only
 * what buyers buy from the finished project.
 */
export function stakeParts(parts: number) {
  return `${parts} stake ${parts === 1 ? "part" : "parts"}`;
}

export function memberPositions(members: ReadonlyArray<{ id: string; name: string; shares: number; called: number; paid: number; advance: number; transferred?: number }>) {
  const contributed = (member: (typeof members)[number]) => Math.max(0, member.paid + member.advance + (member.transferred ?? 0));
  const totalShares = members.reduce((sum, member) => sum + Math.max(0, member.shares), 0);
  const totalPaid = members.reduce((sum, member) => sum + contributed(member), 0);
  return members.map((member) => ({
    member_id: member.id,
    name: member.name,
    shares: member.shares,
    ownership_percent: percent(Math.max(0, member.shares), totalShares),
    called: member.called,
    paid: member.paid,
    advance: member.advance,
    outstanding: Math.max(0, member.called - member.paid),
    transferred: member.transferred ?? 0,
    contributed: contributed(member),
    contribution_percent: percent(contributed(member), totalPaid)
  }));
}

/** Expense categories a new land development project starts with (the app shows the same names as quick titles). */
export const LAND_EXPENSE_CATEGORIES = [
  "Land price payment", "Booking money", "Boundary wall", "Earth filling and development", "Soil test", "Land survey",
  "Architectural design", "Structural design", "RAJUK approval fee", "Lawyer fee", "Registration and mutation",
  "Utility connection", "Site security", "Share launch and marketing", "Office and admin",
] as const;

/* ───────────── Profit distribution and the share project ───────────── */

export const distributionPreviewSchema = z.object({ total_amount: positiveMoney }).strict();

export const distributionCreateSchema = z.object({
  title: text(120).min(2),
  total_amount: positiveMoney,
  account_id: z.string().min(1),
  distributed_on: dateSchema,
  note: text(500).optional(),
  request_key: z.string().uuid()
}).strict();

export enum ShareProjectMode { Create = "create", Link = "link" }
export const shareProjectSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal(ShareProjectMode.Create), name: text(120).min(2), address: text(300).optional() }).strict(),
  z.object({ mode: z.literal(ShareProjectMode.Link), project_id: z.string().min(1) }).strict()
]);

/** Money out of an account for one investor's part of a distribution round. */
export const LAND_PAYOUT_REFERENCE = "land_payout";

/**
 * Splits a payout total by what each investor put in. Whole taka: each gets the floor of their exact
 * part and the leftover taka go to the largest remainders (then list order), so the parts add up.
 * Investors who put in nothing get nothing.
 */
export function splitByInvestment<T extends { id: string; invested: number }>(total: number, investors: ReadonlyArray<T>) {
  const eligible = investors.filter((row) => row.invested > 0);
  const sum = eligible.reduce((n, row) => n + row.invested, 0);
  if (total <= 0 || sum <= 0) return [];
  const bigTotal = BigInt(total), bigSum = BigInt(sum);
  const rows = eligible.map((row, index) => {
    const exact = bigTotal * BigInt(row.invested);
    return { row, index, amount: Number(exact / bigSum), remainder: exact % bigSum, basis_points: Math.round((row.invested / sum) * 10_000) };
  });
  let leftover = total - rows.reduce((n, item) => n + item.amount, 0);
  for (const item of [...rows].sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1))) {
    if (leftover <= 0) break;
    item.amount += 1; leftover -= 1;
  }
  return rows.map(({ row, amount, basis_points }) => ({ ...row, amount, basis_points }));
}

/**
 * Where investors stand. Distributions first give back what was invested, then pay profit.
 * Projected profit is the expected sale value and other income less every cost, paid or still to pay.
 */
export function profitSummary(t: {
  invested: number; distributed: number; expectedSaleValue: number; otherIncome: number; totalCost: number;
  saleCollected: number; cashBalance: number; committed: number;
}) {
  const projectedProfit = t.expectedSaleValue + t.otherIncome - t.totalCost;
  return {
    invested: t.invested,
    distributed: t.distributed,
    capital_returned: Math.min(t.distributed, t.invested),
    profit_paid: Math.max(0, t.distributed - t.invested),
    projected_profit: projectedProfit,
    projected_roi_percent: percent(projectedProfit, t.invested),
    projected_return: t.invested + projectedProfit,
    still_to_return: Math.max(0, t.invested + projectedProfit - t.distributed),
    sale_collected: t.saleCollected,
    // Keep enough for costs already committed: unpaid expenses and the rest of the land price.
    available_to_distribute: Math.max(0, t.cashBalance - t.committed),
  };
}


/** An investor asks to take shares in their own name, free. The owner or an admin approves it. */
export const shareClaimSchema = z.object({
  member_id: z.string().min(1).optional(),
  category_id: z.string().min(1).optional(),
  shares: z.number().int().positive().max(10_000),
  note: text(500).optional()
}).strict();
export const claimDeclineSchema = z.object({ reason: text(500).min(2) }).strict();
