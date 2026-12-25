import { Prisma, type Role } from "@prisma/client";
import { prisma } from "../../core/prisma/client.js";
import { forbidden, notFound } from "../../core/http/api-error.js";
import { DEFAULT_LAND_STAGES, landSettings, landSummary, memberPositions, LAND_EXPENSE_CATEGORIES, nextPrice, priceOn, priceSteps, profitSummary, salePlanStatus, SalePlanLabel, splitByInvestment } from "./land.policy.js";
import { normalizedMobile, tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { transferredBalances } from "./land-extras.policy.js";
import { dhakaToday } from "../expenses/expense-input.js";

type Scope = { tenantId: string; projectId: string };
type Db = Prisma.TransactionClient | typeof prisma;

/** Roles that see every member's figures. Members see only their own row. */
const FULL_VIEW_ROLES: Role[] = ["owner", "admin", "accountant", "approver", "auditor", "cashier"];
export const canSeeAllMembers = (roles: Role[]) => roles.some((role) => FULL_VIEW_ROLES.includes(role));

export async function requireLandProject(scope: Scope) {
  const project = await prisma.project.findFirst({ where: { id: scope.projectId, tenantId: scope.tenantId, isActive: true } });
  if (!project || project.projectType !== "land_development") throw forbidden("This feature belongs to Land development projects");
  return project;
}

/** New land projects start with the usual stages; seeding twice changes nothing. */
export async function seedLandStages(tx: Db, scope: Scope) {
  await tx.landStage.createMany({
    data: DEFAULT_LAND_STAGES.map((stage, index) => ({ ...scope, key: stage.key, title: stage.title, sortOrder: (index + 1) * 10 })),
    skipDuplicates: true
  });
  await tx.expenseCategoryDef.createMany({ data: LAND_EXPENSE_CATEGORIES.map(name => ({ ...scope, name })), skipDuplicates: true });
}

/** Older land projects were created before the default expense categories; give them the set once, never re-adding ones people removed. */
export async function seedLandExpenseCategoriesIfNone(tx: Db, scope: Scope) {
  if (await tx.expenseCategoryDef.count({ where: scope })) return;
  await tx.expenseCategoryDef.createMany({ data: LAND_EXPENSE_CATEGORIES.map(name => ({ ...scope, name })), skipDuplicates: true });
}

/** Income may be recorded by admins, or by the role the project's income flow names. */
export async function canRecordIncome(tenantId: string, roles: Role[]) {
  const progress = await prisma.onboardingProgress.findUnique({ where: { tenantId }, select: { incomeApprovalFlow: true } });
  const flow = progress?.incomeApprovalFlow ?? "accountant_only";
  return roles.includes("admin") || roles.includes("owner") || roles.includes(flow === "accountant_only" ? "accountant" : "approver");
}

const sumBy = <T>(rows: T[], pick: (row: T) => number) => rows.reduce((sum, row) => sum + pick(row), 0);

type CategoryRow = { id: string; sharesForSale: number; askingPrice: number; isActive: boolean; priceSteps?: unknown };
type SoldRow = { shares: number; totalAmount: number; categoryId: string | null };

/** Share counts and values when shares are sold by category. Null when the project sells one equal share. */
/** Unsold shares are valued at each category's price today (price rises included). */
export function categoryPlan(categories: CategoryRow[], activeSales: SoldRow[], today = dhakaToday()) {
  if (!categories.length) return null;
  let totalShares = 0, plannedValue = 0, unsoldValue = 0;
  for (const category of categories) {
    const sold = activeSales.filter((sale) => sale.categoryId === category.id);
    const soldShares = sumBy(sold, (sale) => sale.shares), soldValue = sumBy(sold, (sale) => sale.totalAmount);
    // A closed category sells nothing more: only what it already sold counts.
    const unsold = category.isActive ? Math.max(0, category.sharesForSale - soldShares) : 0;
    totalShares += soldShares + unsold;
    const price = priceOn(category, today);
    plannedValue += soldValue + unsold * price;
    unsoldValue += unsold * price;
  }
  // Sales made before categories existed still count as sold.
  const uncategorised = activeSales.filter((sale) => !sale.categoryId || !categories.some((c) => c.id === sale.categoryId));
  totalShares += sumBy(uncategorised, (sale) => sale.shares);
  plannedValue += sumBy(uncategorised, (sale) => sale.totalAmount);
  return { totalShares, plannedValue, unsoldValue };
}

/** Share categories with what each has sold and has left. */
export async function listCategories(scope: Scope) {
  const [categories, sales] = await Promise.all([
    prisma.landShareCategory.findMany({ where: scope, orderBy: [{ isActive: "desc" }, { sortOrder: "asc" }, { createdAt: "asc" }] }),
    prisma.landShareSale.findMany({ where: { ...scope, status: "active", categoryId: { not: null } }, select: { categoryId: true, shares: true, totalAmount: true } })
  ]);
  const today = dhakaToday();
  return categories.map((category) => {
    const sold = sales.filter((sale) => sale.categoryId === category.id);
    const soldShares = sumBy(sold, (sale) => sale.shares);
    return {
      id: category.id, name: category.name, description: category.description, shares_for_sale: category.sharesForSale,
      asking_price: category.askingPrice, sort_order: category.sortOrder, is_active: category.isActive,
      price_steps: priceSteps(category.priceSteps), current_price: priceOn(category, today), next_price: nextPrice(category, today),
      sold_shares: soldShares, available_shares: category.isActive ? Math.max(0, category.sharesForSale - soldShares) : 0,
      sold_value: sumBy(sold, (sale) => sale.totalAmount), buyers: sold.length
    };
  });
}

/** Live totals behind the overview. Every amount comes from the ledger rows themselves. */
export async function landOverview(scope: Scope, viewer: { roles: Role[]; memberId: string | null; memberIds?: string[] }) {
  const project = await requireLandProject(scope);
  const settings = landSettings(project.landSettings);
  const [stages, links, dues, advances, expenses, incomes, sales, accounts, members, documents] = await Promise.all([
    prisma.landStage.findMany({ where: scope, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] }),
    prisma.landLink.findMany({ where: scope }),
    prisma.due.findMany({ where: scope, select: { memberId: true, scheduleId: true, amount: true, paidAmount: true, waivedAmount: true } }),
    prisma.deposit.findMany({ where: { ...scope, status: "confirmed", allocate: "advance" }, select: { memberId: true, amount: true, refundedAmount: true, allocations: { select: { amount: true } } } }),
    prisma.expense.findMany({ where: { ...scope, status: { in: ["pending", "approved", "paid"] } }, select: { id: true, amount: true, status: true } }),
    prisma.accountTransaction.findMany({ where: { ...scope, referenceType: "income", direction: "money_in", reversedAt: null }, select: { id: true, amount: true } }),
    prisma.landShareSale.findMany({ where: { ...scope, status: "active" }, select: { id: true, shares: true, totalAmount: true, categoryId: true, investorMemberId: true } }),
    prisma.account.findMany({ where: scope, select: { balance: true } }),
    prisma.member.findMany({ where: { ...scope, status: "active" }, select: { id: true, name: true, shares: true }, orderBy: { createdAt: "asc" } }),
    prisma.landDocument.groupBy({ by: ["stageId"], where: { ...scope, deletedAt: null }, _count: true })
  ]);
  const categories = await prisma.landShareCategory.findMany({ where: scope });

  const linkOf = new Map(links.map((link) => [`${link.entryType}:${link.entryId}`, link]));
  const expenseLink = (id: string) => linkOf.get(`expense:${id}`);
  const landExpenses = expenses.filter((row) => expenseLink(row.id)?.purpose === "land_price");
  const saleIncomeIds = new Set(links.filter((link) => link.entryType === "income" && link.purpose === "share_sale").map((link) => link.entryId));
  const remainingAdvance = (row: (typeof advances)[number]) => Math.max(0, row.amount - row.refundedAmount - sumBy(row.allocations, (a) => a.amount));

  const summary = landSummary({
    agreedPrice: settings.agreed_price ?? 0,
    landPricePaid: sumBy(landExpenses.filter((row) => row.status === "paid"), (row) => row.amount),
    landPricePending: sumBy(landExpenses.filter((row) => row.status !== "paid"), (row) => row.amount),
    contributionsCalled: sumBy(dues, (row) => row.amount - row.waivedAmount),
    contributionsPaid: sumBy(dues, (row) => row.paidAmount),
    advanceHeld: sumBy(advances, remainingAdvance),
    expensesPaid: sumBy(expenses.filter((row) => row.status === "paid"), (row) => row.amount),
    expensesPending: sumBy(expenses.filter((row) => row.status !== "paid"), (row) => row.amount),
    otherIncome: sumBy(incomes.filter((row) => !saleIncomeIds.has(row.id)), (row) => row.amount),
    saleTotalShares: settings.sale_total_shares ?? 0,
    salePricePerShare: settings.sale_price_per_share ?? 0,
    sharesSold: sumBy(sales, (row) => row.shares),
    saleValue: sumBy(sales, (row) => row.totalAmount),
    saleCollected: sumBy(incomes.filter((row) => saleIncomeIds.has(row.id)), (row) => row.amount),
    cashBalance: sumBy(accounts, (row) => row.balance),
    categoryPlan: categoryPlan(categories, sales),
    freeShares: sumBy(sales.filter((row) => row.investorMemberId), (row) => row.shares)
  });

  const docCount = new Map(documents.map((row) => [row.stageId, row._count]));
  const stageRows = stages.map((stage) => {
    const stageExpenses = expenses.filter((row) => expenseLink(row.id)?.stageId === stage.id);
    const callIds = new Set(links.filter((link) => link.entryType === "schedule" && link.stageId === stage.id).map((link) => link.entryId));
    const callDues = dues.filter((row) => callIds.has(row.scheduleId));
    const spent = sumBy(stageExpenses.filter((row) => row.status === "paid"), (row) => row.amount);
    return {
      id: stage.id, key: stage.key, title: stage.title, status: stage.status, sort_order: stage.sortOrder,
      budget: stage.budget, notes: stage.notes,
      started_on: stage.startedOn?.toISOString().slice(0, 10) ?? null,
      completed_on: stage.completedOn?.toISOString().slice(0, 10) ?? null,
      spent, awaiting_payment: sumBy(stageExpenses.filter((row) => row.status !== "paid"), (row) => row.amount),
      remaining_budget: stage.budget - spent,
      called: sumBy(callDues, (row) => row.amount - row.waivedAmount), collected: sumBy(callDues, (row) => row.paidAmount),
      documents: docCount.get(stage.id) ?? 0
    };
  });

  const moved = await transferredAmounts(prisma, scope);
  const positions = memberPositions(members.map((member) => {
    const memberDues = dues.filter((row) => row.memberId === member.id);
    return {
      id: member.id, name: member.name, shares: member.shares,
      called: sumBy(memberDues, (row) => row.amount - row.waivedAmount),
      paid: sumBy(memberDues, (row) => row.paidAmount),
      advance: sumBy(advances.filter((row) => row.memberId === member.id), remainingAdvance),
      transferred: moved.get(member.id) ?? 0
    };
  }));
  const own = new Set([viewer.memberId, ...(viewer.memberIds ?? [])].filter(Boolean) as string[]);
  const fullView = canSeeAllMembers(viewer.roles);
  const [payouts, shareProject] = await Promise.all([
    prisma.landProfitPayout.findMany({ where: scope, select: { memberId: true, amount: true } }),
    settings.share_project_id ? prisma.project.findFirst({ where: { id: settings.share_project_id, tenantId: scope.tenantId, isActive: true }, select: { id: true, name: true } }) : null
  ]);
  const invested = sumBy(positions, (row) => row.contributed), distributed = sumBy(payouts, (row) => row.amount);
  const profit = profitSummary({
    invested, distributed, expectedSaleValue: summary.money.expected_sale_value, otherIncome: summary.money.other_income, totalCost: summary.money.total_cost,
    saleCollected: summary.share_sale.collected, cashBalance: summary.money.cash_balance, committed: summary.money.expenses_pending + summary.land_price.remaining
  });
  // Each investor's part follows what they put in: their projected return, profit and what they have been paid so far.
  const investors = positions.map((row) => {
    const part = invested > 0 ? row.contributed / invested : 0;
    const received = sumBy(payouts.filter((payout) => payout.memberId === row.member_id), (payout) => payout.amount);
    return { ...row, received, projected_profit: Math.round(profit.projected_profit * part), projected_return: Math.round(profit.projected_return * part) };
  });
  const shareMembers = shareProject ? await prisma.member.aggregate({ where: { tenantId: scope.tenantId, projectId: shareProject.id, status: "active" }, _count: true, _sum: { shares: true } }) : null;
  return {
    project: { id: project.id, name: project.name, total_shares: project.totalShares },
    settings,
    summary,
    profit,
    share_project: shareProject ? { id: shareProject.id, name: shareProject.name, members: shareMembers?._count ?? 0, shares: shareMembers?._sum.shares ?? 0 } : null,
    stages: stageRows,
    members: fullView ? investors : investors.filter((row) => own.has(row.member_id)),
    members_visible: fullView ? "all" : "own",
    documents_total: sumBy(documents, (row) => row._count),
    unassigned_documents: docCount.get(null) ?? 0
  };
}

/** Contribution calls are schedules; the link row adds their stage and how they were split. */
export async function listCalls(scope: Scope) {
  const [schedules, links, stages] = await Promise.all([
    prisma.schedule.findMany({ where: { ...scope, purpose: "contribution" }, orderBy: { dueDate: "desc" }, include: { dues: { select: { amount: true, paidAmount: true, waivedAmount: true } } } }),
    prisma.landLink.findMany({ where: { ...scope, entryType: "schedule" } }),
    prisma.landStage.findMany({ where: scope, select: { id: true, title: true } })
  ]);
  const linkBySchedule = new Map(links.map((link) => [link.entryId, link]));
  const stageTitle = new Map(stages.map((stage) => [stage.id, stage.title]));
  return schedules.map((schedule) => {
    const link = linkBySchedule.get(schedule.id);
    const called = sumBy(schedule.dues, (row) => row.amount - row.waivedAmount);
    const paid = sumBy(schedule.dues, (row) => row.paidAmount);
    return {
      id: schedule.id, name: schedule.name, status: schedule.status,
      due_date: schedule.dueDate.toISOString().slice(0, 10),
      unit_amount: schedule.unitAmount,
      split_method: link?.splitMethod ?? (schedule.unitAmount ? "ownership" : "custom"),
      stage_id: link?.stageId ?? null, stage_title: link?.stageId ? stageTitle.get(link.stageId) ?? null : null,
      members: schedule.dues.length, called, paid, outstanding: Math.max(0, called - paid)
    };
  });
}

export async function listSales(scope: Scope, onlyId?: string) {
  const where = onlyId ? { ...scope, id: onlyId } : scope;
  const [sales, links, incomes, documents] = await Promise.all([
    prisma.landShareSale.findMany({ where, orderBy: [{ saleDate: "desc" }, { createdAt: "desc" }], include: { category: { select: { id: true, name: true } }, installments: { orderBy: [{ sortOrder: "asc" }, { dueDate: "asc" }] }, units: { select: { id: true, label: true, handedOverOn: true } } } }),
    prisma.landLink.findMany({ where: { ...scope, entryType: "income", purpose: "share_sale", ...(onlyId ? { saleId: onlyId } : {}) } }),
    prisma.accountTransaction.findMany({ where: { ...scope, referenceType: "income", direction: "money_in", reversedAt: null }, select: { id: true, amount: true, occurredOn: true, createdAt: true, description: true, account: { select: { name: true } } } }),
    prisma.landDocument.groupBy({ by: ["saleId"], where: { ...scope, deletedAt: null, saleId: onlyId ?? { not: null } }, _count: true })
  ]);
  const incomeById = new Map(incomes.map((row) => [row.id, row]));
  const docCount = new Map(documents.map((row) => [row.saleId, row._count]));
  const today = dhakaToday();
  return sales.map((sale) => {
    const payments = links.filter((link) => link.saleId === sale.id).map((link) => incomeById.get(link.entryId)).filter((row): row is NonNullable<typeof row> => Boolean(row))
      .sort((a, b) => +(b.occurredOn ?? b.createdAt) - +(a.occurredOn ?? a.createdAt));
    const collected = sumBy(payments, (row) => row.amount);
    const saleDate = sale.saleDate.toISOString().slice(0, 10);
    // Sales made before payment plans existed owe the full price from the sale date.
    // A free investor share has nothing to pay.
    const plan = sale.investorMemberId ? [] : sale.installments.length
      ? sale.installments.map((row) => ({ id: row.id, label: row.label, due_date: row.dueDate.toISOString().slice(0, 10), amount: row.amount }))
      : [{ label: SalePlanLabel.FullPrice as string, due_date: saleDate, amount: sale.totalAmount }];
    const active = sale.status === "active", status = salePlanStatus(plan, collected, today);
    return {
      id: sale.id, buyer_name: sale.buyerName, buyer_mobile: sale.buyerMobile, buyer_email: sale.buyerEmail, buyer_address: sale.buyerAddress,
      category: sale.category ? { id: sale.category.id, name: sale.category.name } : null,
      shares: sale.shares, price_per_share: sale.pricePerShare, total_amount: sale.totalAmount,
      sale_date: saleDate, status: sale.status, note: sale.note,
      collected, receivable: active ? Math.max(0, sale.totalAmount - collected) : 0,
      due_now: active ? status.due_now : 0, overdue: active ? status.overdue : 0, next_due: active ? status.next_due : null,
      plan: status.rows, documents: docCount.get(sale.id) ?? 0, share_member_id: sale.fundMemberId,
      buyer_invited_at: sale.buyerInvitedAt?.toISOString() ?? null,
      investor_member_id: sale.investorMemberId,
      units: [...sale.units].sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true })).map((unit) => ({ id: unit.id, label: unit.label, handed_over_on: unit.handedOverOn?.toISOString().slice(0, 10) ?? null })),
      payments: payments.map((row) => ({ id: row.id, amount: row.amount, account_name: row.account.name, date: (row.occurredOn ?? row.createdAt).toISOString().slice(0, 10), note: row.description }))
    };
  });
}

/** Ledger entries that have no supporting document yet. Attachments stay optional. */
export async function missingDocuments(scope: Scope) {
  const [expenses, deposits, incomes, documents] = await Promise.all([
    prisma.expense.findMany({ where: { ...scope, docFileId: null, status: { in: ["pending", "approved", "paid"] } }, select: { id: true, title: true, amount: true, status: true, expenseDate: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 300 }),
    prisma.deposit.findMany({ where: { ...scope, proofFileId: null, status: { in: ["submitted", "pending_accountant", "pending_approver", "confirmed"] } }, select: { id: true, amount: true, status: true, createdAt: true, member: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 300 }),
    prisma.accountTransaction.findMany({ where: { ...scope, referenceType: "income", direction: "money_in", reversedAt: null }, select: { id: true, amount: true, incomeSource: true, description: true, occurredOn: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 300 }),
    prisma.landDocument.findMany({ where: { ...scope, deletedAt: null, entryId: { not: null } }, select: { entryType: true, entryId: true } })
  ]);
  const documented = new Set(documents.map((row) => `${row.entryType}:${row.entryId}`));
  const rows = [
    ...expenses.filter((row) => !documented.has(`expense:${row.id}`)).map((row) => ({ entry_type: "expense" as const, entry_id: row.id, title: row.title, amount: row.amount, status: row.status, date: (row.expenseDate ?? row.createdAt).toISOString().slice(0, 10) })),
    ...deposits.filter((row) => !documented.has(`deposit:${row.id}`)).map((row) => ({ entry_type: "deposit" as const, entry_id: row.id, title: `Deposit from ${row.member.name}`, amount: row.amount, status: row.status, date: row.createdAt.toISOString().slice(0, 10) })),
    ...incomes.filter((row) => !documented.has(`income:${row.id}`)).map((row) => ({ entry_type: "income" as const, entry_id: row.id, title: row.incomeSource ?? row.description ?? "Income", amount: row.amount, status: "received", date: (row.occurredOn ?? row.createdAt).toISOString().slice(0, 10) }))
  ].sort((a, b) => b.date.localeCompare(a.date));
  return { total: rows.length, entries: rows.slice(0, 200) };
}

/** Confirms a ledger entry belongs to this project before a link or document points at it. */
export async function assertEntry(db: Db, scope: Scope, entryType: "expense" | "income" | "schedule" | "deposit", entryId: string) {
  const found = entryType === "expense" ? await db.expense.findFirst({ where: { ...scope, id: entryId }, select: { id: true } })
    : entryType === "deposit" ? await db.deposit.findFirst({ where: { ...scope, id: entryId }, select: { id: true } })
    : entryType === "schedule" ? await db.schedule.findFirst({ where: { ...scope, id: entryId }, select: { id: true } })
    : await db.accountTransaction.findFirst({ where: { ...scope, id: entryId, referenceType: "income", direction: "money_in" }, select: { id: true } });
  if (!found) throw notFound("That transaction was not found in this project");
}

export async function assertStage(db: Db, scope: Scope, stageId: string | null | undefined) {
  if (!stageId) return;
  const found = await db.landStage.findFirst({ where: { ...scope, id: stageId }, select: { id: true } });
  if (!found) throw notFound("Stage not found");
}

/* ───────────── Investors, profit distribution and the share project ───────────── */

/** Each active investor and what they have put in: contributions paid plus advance still held. */
/** Investment moved by completed stake transfers, per member. */
export async function transferredAmounts(db: Db, scope: Scope) {
  return transferredBalances(await db.landStakeTransfer.findMany({ where: { ...scope, status: "completed" }, select: { sellerMemberId: true, buyerMemberId: true, investedAmount: true } }));
}

export async function landInvestors(db: Db, scope: Scope) {
  const moved = await transferredAmounts(db, scope);
  const [members, dues, advances] = await Promise.all([
    db.member.findMany({ where: { ...scope, status: "active" }, select: { id: true, name: true, shares: true }, orderBy: { createdAt: "asc" } }),
    db.due.findMany({ where: scope, select: { memberId: true, paidAmount: true } }),
    db.deposit.findMany({ where: { ...scope, status: "confirmed", allocate: "advance" }, select: { memberId: true, amount: true, refundedAmount: true, allocations: { select: { amount: true } } } })
  ]);
  return members.map((member) => ({
    ...member,
    invested: Math.max(0, sumBy(dues.filter((row) => row.memberId === member.id), (row) => row.paidAmount)
      + sumBy(advances.filter((row) => row.memberId === member.id), (row) => Math.max(0, row.amount - row.refundedAmount - sumBy(row.allocations, (a) => a.amount)))
      + (moved.get(member.id) ?? 0))
  }));
}

/** How a payout total would be shared, before it is paid. */
export async function previewDistribution(scope: Scope, total: number) {
  return splitByInvestment(total, await landInvestors(prisma, scope)).map((row) => ({
    member_id: row.id, name: row.name, invested: row.invested, share_percent: row.basis_points / 100, amount: row.amount
  }));
}

/** Distribution rounds, newest first. Investors see only their own payouts. */
export async function listDistributions(scope: Scope, viewer: { roles: Role[]; memberId: string | null; memberIds?: string[] }) {
  const own = new Set([viewer.memberId, ...(viewer.memberIds ?? [])].filter(Boolean) as string[]);
  const fullView = canSeeAllMembers(viewer.roles);
  const rows = await prisma.landProfitDistribution.findMany({
    where: scope, orderBy: [{ distributedOn: "desc" }, { createdAt: "desc" }],
    include: { account: { select: { name: true } }, payouts: { include: { member: { select: { name: true } } }, orderBy: { amount: "desc" } } }
  });
  return rows.map((row) => ({
    id: row.id, title: row.title, distributed_on: row.distributedOn.toISOString().slice(0, 10), total_amount: row.totalAmount,
    account_name: row.account.name, note: row.note, investors: row.payouts.length,
    payouts: row.payouts.filter((payout) => fullView || own.has(payout.memberId)).map((payout) => ({
      member_id: payout.memberId, name: payout.member.name, invested: payout.investedAmount, share_percent: payout.shareBasisPoints / 100, amount: payout.amount
    }))
  }));
}

/**
 * Adds a share buyer to the linked fund project, or gives an existing member there the extra shares.
 * The fund project's share count grows when buyers hold more than it allows.
 */
export async function syncBuyerToShareProject(tx: Prisma.TransactionClient, input: {
  tenantId: string; shareProjectId: string; sale: { id: string; buyerName: string; buyerMobile: string | null; buyerEmail: string | null; buyerAddress: string | null; shares: number };
}) {
  const mobile = normalizedMobile(input.sale.buyerMobile);
  if (!mobile) return null;
  const scope = { tenantId: input.tenantId, projectId: input.shareProjectId };
  const user = await tenantAccounts(tx).upsert({
    where: { tenantId_mobile: { tenantId: input.tenantId, mobile } },
    update: {},
    create: { tenantId: input.tenantId, name: input.sale.buyerName, mobile, email: input.sale.buyerEmail ?? undefined }
  });
  const existing = await tx.member.findFirst({ where: { ...scope, OR: [{ userId: user.id }, { mobile }] } });
  const member = existing
    ? await tx.member.update({ where: { id: existing.id }, data: { shares: existing.status === "active" ? { increment: input.sale.shares } : input.sale.shares, status: "active" } })
    : await tx.member.create({ data: { ...scope, userId: user.id, name: input.sale.buyerName, mobile, email: input.sale.buyerEmail, address: input.sale.buyerAddress, shares: input.sale.shares } });
  await tx.projectMembership.upsert({
    where: { projectId_userId_role: { projectId: input.shareProjectId, userId: user.id, role: "member" } },
    update: { memberId: member.id, isActive: true },
    create: { ...scope, userId: user.id, memberId: member.id, role: "member" }
  });
  const held = (await tx.member.aggregate({ where: { ...scope, status: "active" }, _sum: { shares: true } }))._sum.shares ?? 0;
  await tx.project.updateMany({ where: { id: input.shareProjectId, totalShares: { lt: held } }, data: { totalShares: held } });
  await tx.landShareSale.update({ where: { id: input.sale.id }, data: { fundMemberId: member.id } });
  return member;
}

/** A cancelled sale takes its shares back from the buyer's fund membership; with none left, the member is inactive. */
export async function releaseBuyerShares(tx: Prisma.TransactionClient, sale: { fundMemberId: string | null; shares: number }) {
  if (!sale.fundMemberId) return;
  const member = await tx.member.findUnique({ where: { id: sale.fundMemberId } });
  if (!member) return;
  const left = Math.max(0, member.shares - sale.shares);
  await tx.member.update({ where: { id: member.id }, data: left > 0 ? { shares: left } : { status: "inactive" } });
}

