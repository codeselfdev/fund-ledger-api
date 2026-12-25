/**
 * The member story shared by Fund / Shares, Construction and Land development:
 * 36 members (or a chosen part of the roster), five past installments and one current, with every payment state on show.
 */
import type { DepositStatus, PaymentMethod } from "@prisma/client";
import { addDays, addMonths, date, iso, type DemoContext } from "./core.js";
import { ROSTER } from "./roster.js";
import { drawCheque, drawSlip } from "./slips.js";

enum Pay {
  OnTime = "P", Late = "L", LateWithFee = "F", TwoParts = "S", Half = "H", Unpaid = "U",
  AwaitingAccountant = "W", AwaitingApprover = "V", Bounced = "B",
}
enum Allocate { PenaltyFirst = "penalty_first", Advance = "advance" }
type Plan = { story: string; advance?: "after" | "before" };

/** One letter per installment (five past, then the current one). Index matches the roster. */
const PLANS: Plan[] = [
  { story: "PSPLPH" },                                                                             // the demo member login
  { story: "PPPPPP" }, { story: "PPPPPP" }, { story: "PLPPPP" }, { story: "PPPSPP" }, { story: "PPPPPP" }, { story: "PPPPPP" },
  { story: "PPLPPP" }, { story: "PPPPPP" }, { story: "SPPPPP" }, { story: "PPPPPP" }, { story: "PPPPLP" }, { story: "PPPPPP" }, // 12 fully paid
  { story: "PPPPPP", advance: "after" }, { story: "PPPPPP", advance: "after" }, { story: "PPPPPP", advance: "after" },
  { story: "PPPPPU", advance: "before" }, { story: "PPPPPU", advance: "before" },                   // 5 holding advance
  { story: "PPPPPU" }, { story: "PPPLPU" }, { story: "PPPPPU" }, { story: "PPPPPU" }, { story: "PFPPPU" }, { story: "PPPPPU" }, { story: "PPSPPU" }, { story: "PPPPPU" }, // 8 with only the current one open
  { story: "PPPPPW" }, { story: "PPPPPW" }, { story: "PPPPPV" },                                    // 3 awaiting approval
  { story: "PPPPHU" }, { story: "PPPPUU" }, { story: "PPPPBU" }, { story: "PPPLHU" }, { story: "PPPPUU" }, // 5 behind by one
  { story: "PPUUUU" }, { story: "PPHUUU" },                                                        // 2 long overdue
];

const LATE_FEE_PERCENT = 2;

export type LedgerOptions = {
  unit: number;
  installments: [string, string, string, string, string, string];
  payee: string;
  bankId: string; cashId: string;
  /** Mobile wallets only make sense for small tickets. */
  walletLimit: number;
  /** Roster positions to include (position 0, the demo member login, is required). All 36 when left out. */
  memberIndexes?: readonly number[];
};

export function buildMemberLedger(ctx: DemoContext, o: LedgerOptions) {
  const { rows, scope, people, today } = ctx;
  const start = addMonths(today, -7);
  const included = new Set(o.memberIndexes ?? ROSTER.map((_, i) => i));
  if (!included.has(0)) throw new Error("The demo member login (roster position 0) must be included");
  const members = ROSTER.map((m, i) => included.has(i) ? rows.add("member", {
    ...scope, mid: m.mid, name: m.name, mobile: m.mobile, address: m.address, profile: m.profile, shares: m.shares,
    userId: i === 0 ? people.demoMember : null, status: "active", createdAt: ctx.at(addDays(start, Math.floor(i / 6)), `10:${10 + i}`),
  }) : null);
  const shares = ROSTER.reduce((n, m, i) => n + (included.has(i) ? m.shares : 0), 0);
  rows.add("projectMembership", { ...scope, userId: people.demoMember, role: "member", memberId: members[0]!.id });

  const currentDue = addDays(today, 8);
  const dueDates = [-5, -4, -3, -2, -1, 0].map(n => addMonths(currentDue, n));
  const schedules = o.installments.map((name, i) => {
    const announced = i === 5 ? addDays(today, -12) : addDays(dueDates[i]!, -20);
    return rows.add("schedule", {
      ...scope, name, unitAmount: o.unit, totalAmount: o.unit * shares, dueDate: date(dueDates[i]!),
      status: "active", createdById: people.owner, createdAt: ctx.at(announced, "09:30"),
    });
  });
  const dues = members.map((member, m) => !member ? [] : schedules.map((schedule, i) => rows.add("due", {
    ...scope, scheduleId: schedule.id, memberId: member.id, amount: o.unit * ROSTER[m]!.shares, paidAmount: 0, waivedAmount: 0, penaltyDue: 0, penaltyPaid: 0,
    dueDate: date(dueDates[i]!), status: i === 5 ? "upcoming" : "overdue", createdAt: schedule.createdAt,
  })));

  let serial = 0;
  const pay = (m: number, i: number | null, amount: number, day: string, state: DepositStatus = "confirmed", rejectReason?: string) => {
    const member = ROSTER[m]!, record = members[m]!, due = i === null ? null : dues[m]![i]!, n = ++serial;
    const wallet = amount <= o.walletLimit && n % 3 === 0;
    const method: PaymentMethod = rejectReason ? "cheque" : wallet ? (n % 2 ? "bkash" : "nagad") : m === 0 ? (i === 2 ? "bank" : "cheque") : (["cheque", "bank", "cheque", "bank", "cheque", "bank", "cheque", "bank", "cheque", "cash", "cheque", "bank"] as const)[(m + (i ?? 5)) % 12]!;
    const at = ctx.at(day, `${10 + n % 7}:${String((n * 13) % 60).padStart(2, "0")}`), shown = iso(new Date(+at + 6 * 3_600_000));
    const accountId = method === "cash" ? o.cashId : o.bankId, submitter = m === 0 ? people.demoMember : people.accountant;
    const chequeNo = String(4_501_000 + n * 37), txn = `${method === "bank" ? "TRF" : method === "cash" ? "CASH" : method.toUpperCase()}-DEMO-${String(n).padStart(5, "0")}`;
    const purpose = i === null || !due ? "Advance deposit" : o.installments[i]!;
    const image = method === "cheque"
      ? drawCheque({ date: shown, payee: o.payee, amount, accountName: member.name, chequeNo })
      : drawSlip({
        title: method === "bank" ? "Bank transfer advice" : method === "cash" ? "Cash deposit slip" : "Mobile wallet payment", subtitle: `Ref. ${txn}`, amount,
        rows: [["Date", shown], ["Deposited by", `${member.name} (${member.mid})`], ["Credited to", o.payee], ["Purpose", purpose], ["Method", method === "bank" ? "Online transfer" : method === "cash" ? "Cash counter" : `${method} send money`], ["Reference", txn], ["Branch", "Dhanmondi (demo)"]],
      });
    const proofFileId = ctx.attach(`${method}-${member.mid}-${shown}.png`, "deposit_proof", submitter, image, at);
    const confirmed = state === "confirmed", confirmedAt = new Date(Math.min(+at + 20 * 3_600_000, +ctx.now - 30_000));
    const deposit = rows.add("deposit", {
      ...scope, scheduleId: i === null ? null : schedules[i]!.id, memberId: record.id, accountId, amount, method, proofFileId,
      reference: method === "cheque" ? `Cheque ${chequeNo} · Nesta Demo Bank` : txn, allocate: i === null ? Allocate.Advance : Allocate.PenaltyFirst,
      status: state, approvalRoute: "accountant", submittedById: submitter,
      accountantById: state === "pending_accountant" ? null : people.accountant, approverById: confirmed ? people.approver : null,
      rejectedById: rejectReason ? people.approver : null, rejectReason: rejectReason ?? null, confirmedAt: confirmed ? confirmedAt : null, createdAt: at,
    });
    if (due) {
      const penalty = confirmed ? Math.min(amount, due.penaltyDue! - due.penaltyPaid!) : 0, principal = confirmed ? amount - penalty : 0;
      if (principal > due.amount - due.paidAmount!) throw new Error("A demo payment is larger than its due");
      rows.add("depositAllocation", { ...scope, depositId: deposit.id, dueId: due.id, scheduleId: due.scheduleId, amount: confirmed ? amount : 0, principalAmount: confirmed ? principal : null, penaltyAmount: confirmed ? penalty : null, createdAt: at });
      due.paidAmount! += principal; due.penaltyPaid! += penalty;
      if (confirmed) { const done = due.paidAmount === due.amount && due.penaltyPaid === due.penaltyDue; due.status = done ? "paid" : "partial"; due.paidAt = done ? at : null; }
    }
    if (confirmed) {
      const receiptNo = `RCT-${+confirmedAt}-${String(n).padStart(4, "0")}`;
      rows.add("receipt", { ...scope, depositId: deposit.id, memberId: record.id, receiptNo, amount, method, issuedAt: confirmedAt });
      ctx.move({ accountId, direction: "money_in", amount, at: confirmedAt, referenceType: "deposit", referenceId: deposit.id, description: `${i === null ? "Advance deposit" : "Deposit"} receipt ${receiptNo}`, by: people.approver });
      ctx.log("deposit.confirmed", "deposit", deposit.id, people.approver, confirmedAt, { amount, receipt_no: receiptNo, member: member.name });
    }
    return deposit;
  };
  const fee = (m: number, i: number, reason: string) => {
    const due = dues[m]![i]!, amount = Math.round(due.amount * LATE_FEE_PERCENT / 100);
    due.penaltyDue! += amount;
    rows.add("duePenaltyEntry", { ...scope, dueId: due.id, type: "onetime", amount, percent: LATE_FEE_PERCENT, reason, appliedAt: ctx.at(addDays(dueDates[i]!, 5), "09:00") });
    return amount;
  };

  PLANS.forEach((plan, m) => {
    if (!included.has(m)) return;
    const amountDue = o.unit * ROSTER[m]!.shares, half = Math.round(amountDue / 2);
    [...plan.story].forEach((code, i) => {
      const due = dueDates[i]!, onTime = i === 5 ? addDays(today, -(m % 7)) : addDays(due, -(1 + m % 6));
      switch (code as Pay) {
        case Pay.OnTime: pay(m, i, amountDue, onTime); break;
        case Pay.Late: pay(m, i, amountDue, addDays(due, 4 + m % 5)); break;
        case Pay.LateWithFee: { const extra = fee(m, i, "Late payment fee"); pay(m, i, amountDue + extra, addDays(due, 11)); break; }
        case Pay.TwoParts: pay(m, i, half, addDays(due, -6)); pay(m, i, amountDue - half, addDays(due, 2)); break;
        case Pay.Half: pay(m, i, half, i === 5 ? addDays(today, -2) : addDays(due, -1)); break;
        case Pay.AwaitingAccountant: pay(m, i, amountDue, addDays(today, -1), "pending_accountant"); break;
        case Pay.AwaitingApprover: pay(m, i, amountDue, addDays(today, -2), "pending_approver"); break;
        case Pay.Bounced: pay(m, i, amountDue, addDays(due, -2), "rejected", "Cheque returned by the bank: insufficient funds"); break;
        case Pay.Unpaid: break;
      }
    });
    if (plan.advance === "after") pay(m, null, o.unit * (1 + m % 2), addDays(today, -4));
    if (plan.advance === "before") {
      // Paid ahead, then used automatically when the current installment was created.
      const extra = Math.round(o.unit / 2), deposit = pay(m, null, amountDue + extra, addDays(today, -20)), due = dues[m]![5]!;
      rows.add("depositAllocation", { ...scope, depositId: deposit.id, dueId: due.id, scheduleId: due.scheduleId, amount: amountDue, principalAmount: amountDue, penaltyAmount: 0, createdAt: schedules[5]!.createdAt });
      due.paidAmount = amountDue; due.status = "paid"; due.paidAt = schedules[5]!.createdAt;
    }
  });
  for (const m of [34, 35]) if (included.has(m)) fee(m, 2, "Unpaid after the due date");

  followUps(ctx, members.map(m => m?.id ?? null), dues.map(list => list.reduce((n, d) => n + d.amount - d.paidAmount! + d.penaltyDue! - d.penaltyPaid!, 0)));
  return { members, schedules, dues, dueDates };
}

/** Calls and promises behind the overdue members, so Follow-ups has something to act on. */
/** Positions left out of the roster (null) get no calls or recognitions. */
function followUps(ctx: DemoContext, members: Array<string | null>, owed: number[]) {
  const { rows, scope, people, today } = ctx;
  const call = (m: number, days: number, outcome: "committed" | "no_answer", summary: string, promise?: { in: number; amount: number; status: "pending" | "broken" }) => {
    if (!members[m]) return;
    const at = ctx.at(addDays(today, -days), "16:20");
    const log = rows.add("memberCallLog", { ...scope, memberId: members[m]!, outcome, summary, calledAt: at, createdById: people.accountant, createdAt: at });
    if (promise) {
      const day = addDays(today, promise.in);
      rows.add("paymentCommitment", { ...scope, memberId: members[m]!, callLogId: log.id, amount: promise.amount, promisedDate: date(day), summary, status: promise.status, outstandingAtCreate: owed[m]!, createdById: people.accountant, createdAt: at,
        ...(promise.status === "broken" ? { resolvedAt: ctx.at(addDays(day, 1), "00:05"), resolveReason: "Promised date passed without the full payment" } : {}) });
    }
  };
  call(34, 24, "committed", "Will clear two installments after selling stock", { in: -14, amount: Math.round(owed[34]! / 2), status: "broken" });
  call(34, 6, "no_answer", "Called twice, phone switched off");
  call(35, 9, "committed", "Business slow this quarter; asked for more time", { in: 4, amount: Math.round(owed[35]! / 3), status: "pending" });
  call(31, 5, "committed", "Will replace the returned cheque", { in: 2, amount: Math.round(owed[31]! / 2), status: "pending" });
  call(30, 3, "committed", "Salary due next week, will pay then", { in: 6, amount: Math.round(owed[30]! / 2), status: "pending" });
  call(33, 2, "no_answer", "No answer, sent a message instead");
  for (const [m, title, note, minutes, days] of [[5, "Supervised the slab casting", "Stayed on site through the full pour", 540, 26], [1, "Negotiated the cement rate", "Saved about Tk 18 per bag for the project", 180, 41]] as const)
    if (members[m]) rows.add("memberRecognition", { ...scope, memberId: members[m]!, title, note, effortDate: date(addDays(today, -days)), effortMinutes: minutes, status: "accredited", requestedById: people.accountant, reviewedById: people.owner, reviewedAt: ctx.at(addDays(today, -days + 2)), createdAt: ctx.at(addDays(today, -days + 1)) });
  if (members[9]) rows.add("memberRecognition", { ...scope, memberId: members[9]!, title: "Prepared the audit papers", note: "Matched six months of vouchers", effortDate: date(addDays(today, -3)), effortMinutes: 240, status: "pending", requestedById: people.accountant, createdAt: ctx.at(addDays(today, -2)) });
}

type CostInput = { title: string; amount: number; day: string; vendor: string; category: string; kind: "materials" | "construction" | "professional" | "services" | "survey"; accountId: string; status?: "paid" | "approved" | "pending";
  /** Who posted it, when not the accountant: a land investor posts for an owner or admin to approve. */
  by?: { userId: string; label: string } };
/** An expense with its voucher image, category, supplier and (when paid) cash-book entry. */
export function recordExpense(ctx: DemoContext, e: CostInput) {
  const { rows, scope, people } = ctx, at = ctx.at(e.day, "13:30"), status = e.status ?? "paid", paid = status === "paid";
  const vendor = rows.list("vendor").find(v => v.name === e.vendor) ?? rows.add("vendor", { ...scope, name: e.vendor, phone: null, address: "Dhaka (demo)", notes: "Fictional supplier" });
  const category = rows.list("expenseCategoryDef").find(c => c.name === e.category) ?? rows.add("expenseCategoryDef", { ...scope, name: e.category });
  const number = `V-${String(rows.list("expense").length + 1).padStart(4, "0")}`;
  const docFileId = ctx.attach(`voucher-${number}.png`, "expense_document", people.accountant, drawSlip({
    issuer: "Project accounts office", title: "Expense voucher", subtitle: `No. ${number}`, amount: e.amount, stamp: paid ? "PAID · DEMO" : "FOR APPROVAL · DEMO",
    rows: [["Date", e.day], ["Paid to", e.vendor], ["For", e.title], ["Category", e.category], ["Prepared by", e.by?.label ?? "Accounts desk"], ["Approved by", status === "pending" ? "Pending" : "Project approver"]],
  }), at);
  const expense = rows.add("expense", {
    ...scope, title: e.title, amount: e.amount, category: e.kind, categoryDefId: category.id, vendor: e.vendor, vendorId: vendor.id, expenseDate: date(e.day), accountId: e.accountId, docFileId, status,
    createdById: e.by?.userId ?? people.accountant, approvedById: status === "pending" ? null : people.approver, disbursedById: paid ? people.accountant : null, paidAccountId: paid ? e.accountId : null, paidAt: paid ? at : null, createdAt: at,
  });
  if (paid) ctx.move({ accountId: e.accountId, direction: "money_out", amount: e.amount, at, referenceType: "expense", referenceId: expense.id, description: e.title, by: people.accountant, occurredOn: date(e.day) });
  return expense;
}

export function recordIncome(ctx: DemoContext, i: { source: string; description: string; amount: number; day: string; accountId: string }) {
  const { rows, scope, people } = ctx;
  const category = rows.list("incomeCategory").find(c => c.name === i.source) ?? rows.add("incomeCategory", { ...scope, name: i.source });
  const id = category.id, movementId = `inc${ctx.scope.projectId.slice(-8)}${rows.list("activity").length}${i.amount}`;
  ctx.log("income.created", "account_transaction", movementId, people.accountant, ctx.at(i.day, "15:00"), { amount: i.amount, source: i.source });
  ctx.move({ id: movementId, accountId: i.accountId, direction: "money_in", amount: i.amount, at: ctx.at(i.day, "15:00"), referenceType: "income", referenceId: movementId, description: i.description, by: people.accountant, occurredOn: date(i.day), incomeSource: i.source, incomeCategoryId: id });
  return movementId;
}

export type Meeting = [title: string, agenda: string, place: string, daysFromToday: number, time?: string];
type Community = { notices: Array<[title: string, body: string]>; events: Meeting[]; poll?: [title: string, description: string, ...options: string[]] };
/** Notices, past and upcoming events, and an open vote. */
export function community(ctx: DemoContext, c: Community) {
  const { rows, scope, people, today } = ctx;
  c.notices.forEach(([title, body], i) => rows.add("projectNotice", { ...scope, title, body, expiresAt: endOfDay(addDays(today, 30 + i * 10)), createdById: people.owner, createdAt: ctx.at(addDays(today, -1 - i * 6)) }));
  for (const [title, agenda, place, days, time = "17:00"] of c.events) {
    // Reminders count as sent, so running demos never push to the phones of people signed in to them.
    const startsAt = new Date(`${addDays(today, days)}T${time}:00+06:00`), sent = { reminderOneHourSentAt: ctx.now, reminderTenMinSentAt: ctx.now };
    rows.add("projectEvent", { ...scope, title, agenda, place, startsAt, ...sent, createdById: people.owner, createdAt: ctx.at(addDays(today, Math.min(days, 0) - 5)) });
  }
  if (!c.poll) return;
  const [title, description, ...options] = c.poll, expiresAt = endOfDay(addDays(today, 7));
  // The vote reminder job runs every two hours from lastReminderAt; the closing time keeps it quiet.
  const poll = rows.add("poll", { ...scope, title, description, expiresAt, lastReminderAt: expiresAt, createdById: people.owner, createdAt: ctx.at(addDays(today, -4)) });
  const saved = options.map((label, position) => rows.add("pollOption", { ...scope, pollId: poll.id, label, position }));
  [people.owner, people.accountant, people.approver].forEach((userId, i) => rows.add("pollVote", { ...scope, pollId: poll.id, optionId: saved[i === 2 ? 1 : 0]!.id, userId, createdAt: ctx.at(addDays(today, -3)) }));
}
const endOfDay = (day: string) => new Date(`${day}T23:59:00+06:00`);

/** Money moved between two accounts of the project, for example cash taken to the bank. */
export function recordTransfer(ctx: DemoContext, t: { from: string; to: string; amount: number; day: string; note: string }) {
  const by = ctx.people.accountant, at = ctx.at(t.day, "16:30"), transfer = ctx.rows.add("transfer", { ...ctx.scope, fromAccountId: t.from, toAccountId: t.to, amount: t.amount, note: t.note, createdById: by, createdAt: at });
  for (const transferIn of [false, true]) ctx.move({ accountId: transferIn ? t.to : t.from, direction: "transfer", transferIn, amount: t.amount, at, referenceType: "transfer", referenceId: transfer.id, description: t.note, by });
}
