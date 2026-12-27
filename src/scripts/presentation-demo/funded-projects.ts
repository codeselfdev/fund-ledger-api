/** The three member-funded projects: a community building fund, a construction site and a land purchase. */
import { addDays, addMonths, date, json, keys, newId, weekday, type DemoContext } from "./core.js";
import { buildMemberLedger, community, recordExpense, recordIncome, recordTransfer } from "./member-ledger.js";
import { buildSalePlan, DEFAULT_LAND_STAGES, LAND_EXPENSE_CATEGORIES, LAND_PAYOUT_REFERENCE, splitByInvestment } from "../../modules/land/land.policy.js";
import { drawUnits, TRANSFER_FEE_SOURCE } from "../../modules/land/land-extras.policy.js";
import { demoMobile } from "./roster.js";
import { drawSlip } from "./slips.js";

export function fundShares(ctx: DemoContext) {
  const bank = ctx.account("Shapla Heights Project Account", "bank", true).id, cash = ctx.account("Cash in hand", "cash").id;
  const { dueDates } = buildMemberLedger(ctx, {
    unit: 250_000, bankId: bank, cashId: cash, walletLimit: 0, payee: "Shapla Heights Project Account",
    installments: ["1st Installment · Land and piling", "2nd Installment · Foundation", "3rd Installment · Ground floor structure", "4th Installment · 1st to 3rd floor slab", "5th Installment · 4th to 6th floor slab", "6th Installment · Brickwork and roof"],
  });
  const after = (i: number, days: number) => addDays(dueDates[i]!, days);
  const costs: Array<[string, number, number, number, string, string, "materials" | "construction" | "professional" | "services" | "survey"]> = [
    ["Soil test, 6 bore holes", 185_000, 0, 6, "Terra Soil Lab", "Survey and design", "survey"], ["Architectural and structural design", 950_000, 0, 9, "Nokshaghor Architects", "Survey and design", "professional"],
    ["Cast-in-situ piling, 42 piles", 4_350_000, 0, 16, "Padma Foundation Works", "Foundation", "construction"], ["MS rod 60 grade, 24 ton", 2_280_000, 0, 20, "Meghna Steel House", "Building materials", "materials"],
    ["Pile cap and grade beam", 3_100_000, 1, 8, "Padma Foundation Works", "Foundation", "construction"], ["Cement, 3,200 bags", 1_760_000, 1, 12, "Shitol Cement Dealer", "Building materials", "materials"], ["Stone chips and Sylhet sand", 1_420_000, 1, 15, "Jamuna Aggregates", "Building materials", "materials"], ["Underground water reservoir", 1_150_000, 1, 19, "Padma Foundation Works", "Foundation", "construction"],
    ["Ground floor column and slab casting", 2_650_000, 2, 9, "Rahman Builders (demo)", "Structure", "construction"], ["MS rod 60 grade, 31 ton", 2_945_000, 2, 12, "Meghna Steel House", "Building materials", "materials"], ["Ready-mix concrete, 260 cum", 2_860_000, 2, 17, "Dhaka Readymix (demo)", "Building materials", "materials"],
    ["1st to 3rd floor slab labour", 3_250_000, 3, 8, "Rahman Builders (demo)", "Structure", "construction"], ["Cement, 4,000 bags", 2_200_000, 3, 11, "Shitol Cement Dealer", "Building materials", "materials"], ["Shuttering and scaffolding rent", 860_000, 3, 18, "Bandhan Scaffolding", "Structure", "services"], ["MS rod 60 grade, 26 ton", 2_470_000, 3, 20, "Meghna Steel House", "Building materials", "materials"],
    ["4th to 6th floor slab labour", 3_400_000, 4, 6, "Rahman Builders (demo)", "Structure", "construction"], ["Ready-mix concrete, 240 cum", 2_640_000, 4, 9, "Dhaka Readymix (demo)", "Building materials", "materials"], ["First class bricks, 90,000 pcs", 1_170_000, 4, 13, "Turag Bricks", "Building materials", "materials"],
  ];
  for (const [title, amount, i, days, vendor, category, kind] of costs) recordExpense(ctx, { title, amount, day: after(i, days), vendor, category, kind, accountId: bank });
  for (let i = 0; i < 5; i++) {
    recordExpense(ctx, { title: "Site guard and caretaker wages", amount: 46_000, day: after(i, 18), vendor: "Site staff", category: "Site running cost", kind: "services", accountId: cash });
    recordExpense(ctx, { title: "Electricity, water and site office", amount: 18_500 + i * 1_250, day: after(i, 19), vendor: "Utility bills", category: "Site running cost", kind: "services", accountId: cash });
  }
  for (let i = 0; i < 5; i++) recordTransfer(ctx, { from: cash, to: bank, amount: 400_000, day: after(i, 21), note: "Cash deposited to bank" });
  recordTransfer(ctx, { from: bank, to: ctx.account("Reserve fund, fixed deposit", "bank").id, amount: 3_000_000, day: after(4, 20), note: "Reserve placed in fixed deposit" });
  recordExpense(ctx, { title: "Lift booking money, 8 passenger", amount: 1_200_000, day: addDays(ctx.today, -3), vendor: "Skyline Elevators (demo)", category: "Lift and generator", kind: "services", accountId: bank, status: "approved" });
  recordExpense(ctx, { title: "PVC conduit and wiring, floors 1 to 3", amount: 485_000, day: addDays(ctx.today, -1), vendor: "Alo Electric Store", category: "Electrical", kind: "materials", accountId: bank, status: "pending" });
  recordExpense(ctx, { title: "Plumbing pipes and fittings", amount: 362_000, day: ctx.today, vendor: "Jolchobi Sanitary", category: "Plumbing", kind: "materials", accountId: bank, status: "pending" });
  for (const i of [2, 4]) recordIncome(ctx, { source: "Bank profit", description: "Profit on project account", amount: i === 2 ? 64_300 : 71_850, day: after(i, 10), accountId: bank });
  recordIncome(ctx, { source: "Scrap sale", description: "Rod offcuts and empty cement bags", amount: 38_500, day: after(4, 15), accountId: cash });
  community(ctx, {
    notices: [["6th installment is open", "Please pay the 6th installment before the due date. Cheques go to Shapla Heights Project Account."], ["Audit papers are ready", "Accounts for the last quarter are ready. Any owner can see the vouchers at the site office."], ["6th floor slab completed", "The 6th floor slab was cast on schedule. Curing continues for 21 days."]],
    events: [
      ["Quarterly owners' meeting", "Progress report, accounts for the quarter, lift selection and any other business", "Site office, Shapla Heights", 10],
      ["Site visit: brickwork and roof", "Walk through the 4th to 6th floor with the engineer", "Shapla Heights site", 4, "10:00"],
      ["6th floor slab casting day", "Casting supervised by the building committee", "Shapla Heights site", -21, "08:00"],
    ],
    poll: ["Which lift should we install?", "One vote per member. The committee will follow the majority.", "8 passenger, Korea", "8 passenger, Italy", "10 passenger, China"],
  });
  return { totalShares: 42 };
}

export function construction(ctx: DemoContext) {
  const { rows, scope, people, today } = ctx;
  const bank = ctx.account("Sunrise Heights Site Account", "bank", true).id, cash = ctx.account("Site cash", "cash").id;
  const { dueDates } = buildMemberLedger(ctx, {
    unit: 200_000, bankId: bank, cashId: cash, walletLimit: 0, payee: "Sunrise Heights Site Account",
    installments: ["1st Installment · Booking and piling", "2nd Installment · Foundation", "3rd Installment · RCC frame, lower floors", "4th Installment · RCC frame, upper floors", "5th Installment · Brickwork and MEP", "6th Installment · Finishing work"],
  });
  const after = (i: number, days: number) => addDays(dueDates[i]!, days), begin = after(0, 4);
  // name, budget, still to spend, planned start/end as month offsets, status
  const phaseData = [["Foundation", 9_200_000, 0, 0, 2, "completed"], ["Structure (RCC frame)", 21_500_000, 5_600_000, 1, 6, "active"], ["Brickwork & plaster", 8_600_000, 4_500_000, 3, 8, "active"], ["Electrical & plumbing", 9_400_000, 5_000_000, 4, 10, "active"], ["Finishing", 9_300_000, 6_800_000, 5, 13, "active"]] as const;
  const heads = phaseData.map(([name, budget, forecast, from, to, status], i) => {
    const plannedStart = addMonths(begin, from), plannedEnd = addMonths(begin, to), created = ctx.at(addDays(begin, -5), `10:0${i}`);
    const phase = rows.add("constructionPhase", { ...scope, name, plannedStart: date(plannedStart), plannedEnd: date(plannedEnd), actualStart: date(plannedStart < today ? plannedStart : addDays(today, -10)), actualEnd: status === "completed" ? date(addDays(plannedEnd, 6)) : null, status, responsibleUserId: people.approver, ...keys({ name }), createdById: people.accountant, createdAt: created });
    return rows.add("constructionCostHead", { ...scope, name, phase: name, phaseId: phase.id, category: "materials", budget, revisedBudget: budget, forecastRemaining: forecast, status: "approved", createdById: people.accountant, decidedById: people.owner, createdAt: created });
  });
  const costs: Array<[string, number, number, number, number, string]> = [ // title, head, amount, installment, days after its due date, supplier
    ["Piling and excavation", 0, 4_600_000, 0, 14, "Padma Foundation Works"], ["Mat foundation concrete", 0, 4_450_000, 1, 12, "Dhaka Readymix (demo)"], ["MS rod for frame, 35 ton", 1, 3_400_000, 2, 10, "Meghna Steel House"],
    ["Bricks, first lot", 2, 2_300_000, 3, 11, "Turag Bricks"], ["Bricks and plaster sand", 2, 1_800_000, 3, 17, "Turag Bricks"], ["Main electrical line and pipes", 3, 1_300_000, 4, 8, "Alo Electric Store"], ["Sample flat finishing", 4, 1_650_000, 4, 13, "Nur Tiles & Finishes"],
  ];
  for (const [title, h, amount, i, days, vendor] of costs) {
    const expense = recordExpense(ctx, { title, amount, day: after(i, days), vendor, category: heads[h]!.name, kind: "construction", accountId: bank });
    rows.add("constructionCostAllocation", { ...scope, expenseId: expense.id, costHeadId: heads[h]!.id, amount, ...keys({ title }), createdById: people.accountant });
  }
  for (let i = 0; i < 5; i++) {
    for (const [title, amount, days] of [["Site guard and store keeper", 38_000, 17], ["Water, electricity and generator fuel", 24_500 + i * 1_500, 18], ["Safety gear and small tools", 11_800 + i * 900, 19]] as const) {
      const expense = recordExpense(ctx, { title, amount, day: after(i, days), vendor: "Site running cost", category: "Site running cost", kind: "services", accountId: cash });
      rows.add("constructionCostAllocation", { ...scope, expenseId: expense.id, costHeadId: heads[i < 2 ? 0 : 1]!.id, amount, ...keys({ title, i }), createdById: people.accountant });
    }
    recordTransfer(ctx, { from: cash, to: bank, amount: 300_000, day: after(i, 21), note: "Site cash deposited to bank" });
  }
  const contracts = ([
    ["Rahman Builders", "RCC frame", 18_000_000, 1, [[2_750_000, 1, 0], [3_600_000, 2, 0], [2_700_000, 3, 0], [3_350_000, 4, 850_000]]],
    ["Delta Electric & Plumbing", "MEP works", 6_200_000, 3, [[900_000, 3, 0], [1_000_000, 4, 255_000]]],
    ["Nur Tiles & Finishes", "Floor and wall tiling", 3_100_000, 4, [[400_000, 4, 0]]],
  ] as Array<[string, string, number, number, Array<[number, number, number]>]>).map(([name, title, amount, h, bills]) => {
    const contractor = rows.add("constructionContractor", { ...scope, name, address: "Dhaka (demo)" });
    const contract = rows.add("constructionContract", { ...scope, contractorId: contractor.id, costHeadId: heads[h]!.id, title, amount, revisedAmount: amount, retentionBps: 500, certifiedAmount: 0, retentionHeld: 0, ...keys({ title }), createdById: people.accountant, createdAt: ctx.at(after(0, 10)) });
    for (const [certified, i, unpaid] of bills) {
      const day = after(i, 16), retention = certified * 0.05, net = certified - retention, previous = contract.certifiedAmount!;
      const bill = rows.add("constructionRunningBill", { ...scope, contractId: contract.id, cumulativeCertified: previous + certified, previousCertified: previous, currentCertified: certified, retention, advanceRecovery: 0, netPayable: net, paidAmount: net - unpaid, billDate: date(day), status: "approved", note: `Work measured on ${day}`, createdById: people.accountant, decidedById: people.owner, decidedAt: ctx.at(day), ...keys({ title, i }), createdAt: ctx.at(day) });
      contract.certifiedAmount = previous + certified; contract.retentionHeld! += retention;
      const payment = rows.add("constructionPayment", { ...scope, kind: "running_bill", runningBillId: bill.id, accountId: bank, amount: net - unpaid, paymentDate: date(addDays(day, 1)), reference: "Demo cheque payment", ...keys({ title, i, pay: 1 }), createdById: people.accountant, createdAt: ctx.at(addDays(day, 1)) });
      ctx.move({ accountId: bank, direction: "money_out", amount: net - unpaid, at: ctx.at(addDays(day, 1), "14:00"), referenceType: "construction_running_bill", referenceId: payment.id, description: `Running bill · ${name}`, by: people.accountant, occurredOn: date(addDays(day, 1)) });
    }
    return contract;
  });
  // Waiting for review: one of each kind.
  const rcc = contracts[0]!;
  rows.add("constructionRunningBill", { ...scope, contractId: rcc.id, cumulativeCertified: rcc.certifiedAmount! + 900_000, previousCertified: rcc.certifiedAmount!, currentCertified: 900_000, retention: 45_000, advanceRecovery: 0, netPayable: 855_000, billDate: date(addDays(today, -1)), note: "7th floor slab, bill for approval", createdById: people.accountant, ...keys({ pending: "bill" }), createdAt: ctx.at(addDays(today, -1)) });
  rows.add("constructionChangeOrder", { ...scope, costHeadId: heads[4]!.id, budgetChange: 460_000, contractChange: 0, reason: "Roof waterproofing added", createdById: people.accountant, ...keys({ pending: "change" }), createdAt: ctx.at(addDays(today, -2)) });

  const store = rows.add("inventoryLocation", { ...scope, name: "Main store", isDefault: true });
  const materials = ([["Cement", "bags", 560, 1180, 50, 318, 200, 1], ["Bricks", "pcs", 14, 48_000, 2_900, 11_600, 500, 2], ["MS Rod 16mm", "kg", 98, 38_500, 700, 4_200, 300, 1], ["Sand", "cft", 60, 4_200, 290, 880, 800, 2], ["Floor tiles", "sft", 150, 2_600, 210, 400, 500, 4]] as const).map(([name, unit, rate, used, wasted, left, allowance, h]) => {
    const item = rows.add("inventoryItem", { ...scope, name, unit, costPrice: rate, quantity: left, reorderLevel: Math.round(left / 2) }), opened = ctx.at(after(1, 5));
    rows.add("stockMovement", { ...scope, itemId: item.id, locationId: store.id, type: "adjustment_increase", quantity: used + wasted + left, quantityAfter: used + wasted + left, referenceType: "opening_stock", referenceId: item.id, reason: "Opening stock", createdById: people.accountant, createdAt: opened });
    const boq = rows.add("constructionBoq", { ...scope, costHeadId: heads[h]!.id, name, unit, quantity: used + wasted + left, rate, estimated: (used + wasted + left) * rate });
    rows.add("constructionWasteLimit", { ...scope, itemId: item.id, allowanceBps: allowance });
    let balance = used + wasted + left;
    for (const [kind, quantity, reason] of [["consume", used, "Used on site"], ["waste", wasted, name === "Cement" ? "Rain damage" : name === "Bricks" ? "Breakage" : "Cutting loss"]] as const) {
      balance -= quantity;
      const entry = rows.add("constructionMaterialEntry", { ...scope, itemId: item.id, boqId: boq.id, kind, quantity, unitRate: rate, entryDate: date(addDays(today, -6)), reason, ...keys({ name, kind }), createdById: people.accountant });
      rows.add("stockMovement", { ...scope, itemId: item.id, locationId: store.id, type: "adjustment_decrease", quantity: -quantity, quantityAfter: balance, referenceType: `construction_${kind}`, referenceId: entry.id, reason, createdById: people.accountant, createdAt: ctx.at(addDays(today, -6), kind === "consume" ? "12:00" : "12:10") });
    }
    return { item, boq };
  });
  const cement = rows.add("vendor", { ...scope, name: "Shitol Cement Dealer", address: "Dhaka (demo)", notes: "Fictional supplier" });
  rows.add("constructionSupplierBill", { ...scope, vendorId: cement.id, costHeadId: heads[1]!.id, boqId: materials[0]!.boq.id, number: "SC-600", description: "600 bags of cement", amount: 336_000, billDate: date(addDays(today, -1)), createdById: people.accountant, ...keys({ pending: "supplier" }) });

  const crew = [["Mason", 8, 950], ["Helper", 14, 650], ["Rod binder", 6, 900], ["Shuttering carpenter", 4, 900], ["Electrician", 2, 1_100]] as const;
  const notes = ["7th floor shuttering finished", "Rod binding, 7th floor slab", "Level 5 brickwork", "Slab casting, half the floor", "Curing and level 5 plaster"];
  let logged = 0;
  for (let back = 9; back >= 1 && logged < 5; back--) {
    const day = addDays(today, -back);
    if (weekday(day) === 5) continue; // Friday off
    const labor = crew.map(([role, workers, rate], i) => ({ role, workers: workers - (logged + i) % 2, rate, cost_head_id: heads[role === "Electrician" ? 3 : 1]!.id }));
    const laborIds = labor.map(l => rows.add("constructionLaborEntry", { ...scope, costHeadId: l.cost_head_id, workerName: `${l.role} crew`, workDate: date(day), units: l.workers, rate: l.rate, amount: l.workers * l.rate, status: "approved", createdById: people.accountant, decidedById: people.owner, decidedAt: ctx.at(day, "19:00"), ...keys({ day, l }), createdAt: ctx.at(day, "18:00") }).id);
    rows.add("constructionSiteLog", { ...scope, workDate: date(day), content: json({ labor, materials: [], expense_ids: [], photo_ids: [], note: notes[logged] }), status: "approved", laborIds, createdById: people.accountant, decidedById: people.owner, submittedAt: ctx.at(day, "18:00"), decidedAt: ctx.at(day, "19:00"), createdAt: ctx.at(day, "17:30") });
    logged++;
  }
  const small = ([["Truck rent, sand", 3_500], ["Mixer machine fuel", 1_800], ["Tea and snacks for crew", 900]] as const).map(([title, amount]) => recordExpense(ctx, { title, amount, day: today, vendor: "Site staff", category: "Site running cost", kind: "construction", accountId: cash, status: "pending" }).id);
  rows.add("constructionSiteLog", { ...scope, workDate: date(today), status: "draft", createdById: people.accountant, content: json({ labor: crew.map(([role, workers, rate]) => ({ role, workers, rate, cost_head_id: heads[1]!.id })), materials: [{ item_id: materials[0]!.item.id, boq_id: materials[0]!.boq.id, quantity: 42 }, { item_id: materials[2]!.item.id, boq_id: materials[2]!.boq.id, quantity: 650 }], expense_ids: small, photo_ids: [], note: "7th floor slab casting and level 5 brickwork" }) });
  community(ctx, {
    notices: [["7th floor casting this week", "Please keep children away from the site during casting hours."], ["6th installment is open", "The 6th installment covers finishing work. Please pay before the due date."], ["Visitors need a helmet", "Collect a safety helmet at the gate before entering the site."]],
    events: [["Site visit with the engineer", "Walk the 5th to 7th floor, check brickwork quality and approve tile samples", "Sunrise Heights, gate 1", 6, "10:00"], ["Members' progress meeting", "Work progress, cost against budget and finishing schedule", "Site office", 13], ["Safety training for workers", "Working at height, helmets and first aid", "Sunrise Heights site", -9, "09:00"]],
    poll: ["Tile colour for the common areas", "Samples are on display at the site office.", "Off-white", "Light grey"],
  });
  return { totalShares: 42, stockManagementEnabled: true, constructionSettings: { building: "Sunrise Heights", site: "Bashundhara R/A, Dhaka (demo)", start_date: begin, end_date: addMonths(begin, 21), financial_target: 58_000_000, total_shares: 42, note: "Fictional project for demonstration." } };
}

/** Share categories put up for sale once the land is developed. Prices are for a share of the developed land. */
export const LAND_DEMO_CATEGORIES = [
  ["Market floor shop", "Ground floor shop, about 220 sq ft", 12, 450_000], ["Large flat", "Land share for a 1,650 sq ft flat, south facing", 8, 1_000_000],
  ["Extra large flat", "Land share for a 2,100 sq ft flat with a family lounge", 4, 1_300_000], ["Penthouse", "Top floor with a private roof terrace", 1, 2_000_000],
] as const;
/** Money paid back to investors in the demo's first distribution round. */
export const LAND_DEMO_DISTRIBUTION = 1_000_000;
/** The fund project share buyers join; it then runs the building from its own portal. */
export const LAND_SHARE_PROJECT = { name: "Meghna Green Shareholders", address: "Sonargaon, Narayanganj (demo)", totalShares: LAND_DEMO_CATEGORIES.reduce((n, row) => n + row[2], 0) };

/**
 * Roster positions of the land project's investors. A small group buys the land and then sells shares to many more
 * buyers, so the demo keeps six investors against about fifteen shareholders.
 */
export const LAND_DEMO_INVESTORS = [0, 2, 5, 15, 28, 31] as const;
/** Roster position of the separate investor login: Farzana Haque, a land investor only (the member login is position 0). */
export const LAND_DEMO_INVESTOR_LOGIN = 2;
/** The demo's lottery seed, so the shop units land the same way on every run. */
export const LAND_DEMO_DRAW_SEED = "6d656768-6e61-2067-7265-656e2064656d";
/** Fee on the demo's completed stake transfer, recorded as project income. */
export const LAND_DEMO_TRANSFER_FEE = 15_000;

type LandCategory = typeof LAND_EXPENSE_CATEGORIES[number];
/** Files each demo land cost under one of the standard land expense categories, by the start of its title. */
const LAND_COST_CATEGORY: Array<[string, LandCategory]> = [
  ["Booking money", "Booking money"], ["Land price", "Land price payment"], ["Boundary wall", "Boundary wall"], ["Digital survey", "Land survey"],
  ["Soil test", "Soil test"], ["Concept plan", "Architectural design"], ["Architectural", "Architectural design"], ["Structural design", "Structural design"],
  ["Lawyer fee", "Lawyer fee"], ["Plan approval", "RAJUK approval fee"], ["Land caretaker", "Site security"], ["Office rent", "Office and admin"],
];
const landCategory = (title: string): LandCategory => LAND_COST_CATEGORY.find(([start]) => title.startsWith(start))?.[1] ?? "Office and admin";

export function landDevelopment(ctx: DemoContext) {
  const { rows, scope, people, today } = ctx;
  const bank = ctx.account("Meghna Green Land Account", "bank", true).id, cash = ctx.account("Cash in hand", "cash").id;
  const { dueDates, schedules, members: investors, dues } = buildMemberLedger(ctx, {
    // Six investors carry the whole land price, so each stake part is called for far more than a share in the 36-member projects.
    unit: 300_000, bankId: bank, cashId: cash, walletLimit: 50_000, payee: "Meghna Green Land Account",
    // Six investors that still show on time, late, in two parts, advance, awaiting approval, a bounced cheque and overdue.
    memberIndexes: LAND_DEMO_INVESTORS,
    // Investors put money in by investment calls; shareholders pay by their own payment plan (down payment, then installments).
    installments: ["Investment call 1 · Land booking", "Investment call 2 · Boundary and survey", "Investment call 3 · Land price and concept plan", "Investment call 4 · Design and drawings", "Investment call 5 · Registration and legal", "Investment call 6 · Balance to land seller"],
  });
  const after = (i: number, days: number) => addDays(dueDates[i]!, days);
  // The same expense categories a new land project gets from the API.
  for (const name of LAND_EXPENSE_CATEGORIES) rows.add("expenseCategoryDef", { ...scope, name });
  const budgets = [1_500_000, 900_000, 250_000, 300_000, 700_000, 450_000, 600_000, 1_200_000, 200_000, 12_500_000, 0];
  const done = 5, stages = DEFAULT_LAND_STAGES.map((stage, i) => rows.add("landStage", {
    ...scope, key: stage.key, title: stage.title, sortOrder: (i + 1) * 10, budget: budgets[i]!, status: i < done ? "done" : i < 10 ? "in_progress" : "not_started",
    startedOn: i < 10 ? date(after(Math.min(i, 4), 2)) : null, completedOn: i < done ? date(after(Math.min(i, 4), 18) < today ? after(Math.min(i, 4), 18) : today) : null,
  }));
  schedules.forEach((s, i) => rows.add("landLink", { ...scope, entryType: "schedule", entryId: s.id, stageId: stages[[0, 1, 3, 4, 7, 9][i]!]!.id, purpose: "contribution", splitMethod: "ownership", createdById: people.owner }));
  const costs: Array<[string, number, number, number, number, string, boolean]> = [ // title, amount, installment, days, stage, vendor, land price
    ["Booking money to land seller", 1_500_000, 0, 10, 0, "Abdul Gafur (land seller, demo)", true], ["Boundary wall, first part", 290_000, 0, 16, 1, "Rahman Builders (demo)", false], ["Digital survey", 85_000, 1, 6, 2, "Terra Soil Lab", false], ["Soil test", 120_000, 1, 9, 2, "Terra Soil Lab", false],
    ["Land price, 2nd payment", 1_300_000, 1, 14, 9, "Abdul Gafur (land seller, demo)", true], ["Concept plan: market and residence", 250_000, 2, 9, 3, "Nokshaghor Architects", false], ["Land price, 3rd payment", 1_450_000, 2, 15, 9, "Abdul Gafur (land seller, demo)", true],
    ["Architectural drawings", 340_000, 3, 8, 4, "Nokshaghor Architects", false], ["Land price, 4th payment", 1_350_000, 3, 14, 9, "Abdul Gafur (land seller, demo)", true], ["Lawyer fee and deed search", 180_000, 4, 6, 7, "Ain Sheba Chambers (demo)", false], ["Structural design, first part", 160_000, 4, 11, 5, "Nokshaghor Architects", false], ["Land price, 5th payment", 1_100_000, 4, 15, 9, "Abdul Gafur (land seller, demo)", true],
    ["Land price, final payment", 3_300_000, 5, -10, 9, "Abdul Gafur (land seller, demo)", true],
  ];
  for (const [title, amount, i, days, stage, vendor, price] of costs) {
    const e = recordExpense(ctx, { title, amount, day: after(i, days), vendor, category: landCategory(title), kind: price ? "services" : "professional", accountId: bank });
    rows.add("landLink", { ...scope, entryType: "expense", entryId: e.id, stageId: stages[stage]!.id, purpose: price ? "land_price" : "general", createdById: people.accountant });
  }
  for (let i = 0; i < 5; i++) {
    // Investors pay by bank or cheque, so the office draws cash for the monthly running costs.
    recordTransfer(ctx, { from: bank, to: cash, amount: 30_000, day: after(i, 17), note: "Cash withdrawn for site and office costs" });
    recordExpense(ctx, { title: "Land caretaker wages", amount: 14_000, day: after(i, 18), vendor: "Site staff", category: landCategory("Land caretaker"), kind: "services", accountId: cash });
    recordExpense(ctx, { title: "Office rent and utilities", amount: 12_500, day: after(i, 19), vendor: "Office landlord", category: landCategory("Office rent"), kind: "services", accountId: cash });
  }
  const pending = recordExpense(ctx, { title: "Plan approval application fee", amount: 145_000, day: addDays(today, -1), vendor: "Approval authority (demo)", category: landCategory("Plan approval"), kind: "services", accountId: bank, status: "pending" });
  rows.add("landLink", { ...scope, entryType: "expense", entryId: pending.id, stageId: stages[6]!.id, purpose: "general", createdById: people.accountant });
  // The demo investor posted this one; it waits for the owner or an admin before it reaches the accounts.
  const fromInvestor = recordExpense(ctx, { title: "Site guard for December", amount: 45_000, day: addDays(today, -2), vendor: "Site staff", category: landCategory("Land caretaker"), kind: "services", accountId: cash, status: "pending", by: { userId: people.demoInvestor ?? people.demoMember, label: "Investor" } });
  rows.add("landLink", { ...scope, entryType: "expense", entryId: fromInvestor.id, stageId: stages[1]!.id, purpose: "general", createdById: people.demoInvestor ?? people.demoMember });
  // Shares are sold by category, each with its own count and asking price; buyers pay a down payment, then installments.
  const shareProjectId = ctx.links.shareProjectId;
  // Early buyers pay less: the shops and large flats go up on set dates.
  const priceRises: Array<Array<{ starts_on: string; price: number }>> = [[{ starts_on: addDays(today, 45), price: 500_000 }], [{ starts_on: addDays(today, 30), price: 1_100_000 }], [], []];
  const shareCategories = LAND_DEMO_CATEGORIES.map(([name, description, sharesForSale, askingPrice], n) => rows.add("landShareCategory", { ...scope, name, description, sharesForSale, askingPrice, priceSteps: json(priceRises[n] ?? []), sortOrder: (n + 1) * 10, createdById: people.owner, createdAt: ctx.at(addDays(today, -30)) }));
  const buyers: Array<[string, number, number, number, number, number, number[]]> = [ // buyer, category, shares, days ago, down payment %, installments (every 2 months), payments
    ["Shamsul Alam Traders", 0, 3, 26, 30, 3, [600_000, 400_000]], ["Nadia Rahman", 0, 1, 22, 30, 3, [450_000]], ["Green Valley Mart", 0, 2, 18, 30, 3, [300_000]],
    ["Omar Faruk", 0, 1, 14, 30, 3, [200_000, 100_000]], ["Rupali Fashion House", 0, 2, 10, 30, 3, []],
    ["Farhana Kabir", 1, 1, 40, 30, 6, [300_000]], ["Mahbub Hasan", 2, 1, 20, 30, 6, [350_000]], ["Sultana Pervin", 3, 1, 3, 30, 4, [600_000]],
    ["Tasnim Ara", 0, 1, 7, 30, 3, [135_000]], ["Riverside Pharmacy (demo)", 0, 1, 4, 30, 3, [135_000]],
    ["Ahsan Habib", 1, 1, 55, 30, 6, [300_000, 117_000]], ["Nusrat Jahan", 1, 1, 12, 40, 4, [400_000]], ["Rafiq Uddin", 1, 1, 6, 30, 6, [300_000]],
    ["Selina Khatun", 2, 1, 33, 30, 6, [390_000]],
  ];
  const soldShares = buyers.reduce((n, buyer) => n + buyer[2], 0);
  buyers.forEach(([buyerName, c, shares, ago, downPercent, count, payments], n) => {
    const category = shareCategories[c]!, sold = addDays(today, -ago), total = shares * category.askingPrice!;
    const sale = rows.add("landShareSale", { ...scope, categoryId: category.id, buyerName, buyerMobile: demoMobile(501 + n), buyerAddress: "Dhaka (demo)", shares, pricePerShare: category.askingPrice!, totalAmount: total, saleDate: date(sold), note: `${category.name} share`, createdById: people.accountant, createdAt: ctx.at(sold) });
    buildSalePlan({ total, saleDate: sold, downPayment: Math.round(total * downPercent / 100), installments: count, everyMonths: 2, firstDueDate: addMonths(sold, 2) })
      .forEach((row, k) => rows.add("landSaleInstallment", { ...scope, saleId: sale.id, label: row.label, amount: row.amount, dueDate: date(row.due_date), sortOrder: (k + 1) * 10, createdAt: ctx.at(sold) }));
    payments.forEach((amount, p) => {
      const id = recordIncome(ctx, { source: "Share sale", description: `Share sale · ${buyerName}`, amount, day: addDays(sold, Math.min(ago, 1 + p * 6)), accountId: bank });
      rows.add("landLink", { ...scope, entryType: "income", entryId: id, stageId: stages[8]!.id, purpose: "share_sale", saleId: sale.id, createdById: people.accountant });
    });
    // Buyers join the fund project that runs the developed land; their shares follow them there.
    if (shareProjectId) sale.fundMemberId = rows.add("member", { tenantId: scope.tenantId, projectId: shareProjectId, name: buyerName, mobile: demoMobile(501 + n), address: "Dhaka (demo)", shares, status: "active", createdAt: ctx.at(sold) }).id;
    const agreement = ctx.attach(`share-agreement-${n + 1}.png`, "land_document", people.accountant, drawSlip({ issuer: "Meghna Green Land", title: "Share sale agreement", subtitle: "Placeholder document", amount: total, stamp: "SAMPLE · DEMO", rows: [["Buyer", buyerName], ["Category", category.name!], ["Shares", String(shares)], ["Date", sold], ["Status", "Signed"]] }), ctx.at(sold));
    rows.add("landDocument", { ...scope, fileId: agreement, title: `Share sale agreement · ${buyerName}`, category: "sale_agreement", saleId: sale.id, stageId: stages[8]!.id, documentDate: date(sold), note: "Placeholder for demonstration", uploadedById: people.accountant, createdAt: ctx.at(sold) });
  });
  // An investor took a large flat in their own name, free; the demo investor login asks for an extra large flat.
  const keeper = investors.find((member, m) => member && m !== 0 && m !== LAND_DEMO_INVESTOR_LOGIN);
  if (keeper) {
    const taken = addDays(today, -4), sale = rows.add("landShareSale", { ...scope, categoryId: shareCategories[1]!.id, buyerName: keeper.name!, buyerMobile: keeper.mobile!, buyerAddress: keeper.address ?? null, investorMemberId: keeper.id,
      shares: 1, pricePerShare: 0, totalAmount: 0, saleDate: date(taken), status: "active", note: "Taken free by an investor", createdById: people.owner, createdAt: ctx.at(taken) });
    if (shareProjectId) sale.fundMemberId = rows.add("member", { tenantId: scope.tenantId, projectId: shareProjectId, name: keeper.name!, mobile: keeper.mobile!, address: keeper.address ?? null, shares: 1, status: "active", createdAt: ctx.at(taken) }).id;
  }
  const claimant = people.demoInvestor ? investors[LAND_DEMO_INVESTOR_LOGIN] : investors[0];
  if (claimant) rows.add("landShareSale", { ...scope, categoryId: shareCategories[2]!.id, buyerName: claimant.name!, buyerMobile: claimant.mobile!, buyerAddress: claimant.address ?? null, investorMemberId: claimant.id,
    shares: 1, pricePerShare: 0, totalAmount: 0, saleDate: date(today), status: "requested", note: "For my parents to live in", createdById: people.demoInvestor ?? people.demoMember, createdAt: ctx.at(addDays(today, -1), "18:00") });
  // The first buyers gave an email; two have their sign-in invitation to the shareholders' project.
  const demoSales = rows.list("landShareSale");
  ["shamsul.traders@example.com", "nadia.rahman@example.com", "greenvalley.mart@example.com"].forEach((email, n) => {
    const sale = demoSales[n]!; sale.buyerEmail = email;
    if (n < 2) sale.buyerInvitedAt = ctx.at(addDays(today, -(n + 2)), "11:00");
  });
  // Units: the shop floor has its units and a finished lottery, with one shop handed over; the large flats have
  // their units waiting for a lottery; the bigger flats and the penthouse have none yet.
  const shopUnits = Array.from({ length: 12 }, (_, i) => rows.add("landUnit", { ...scope, categoryId: shareCategories[0]!.id, label: `Shop G-${String(i + 1).padStart(2, "0")}`, floor: "Ground", sizeSqft: 220, sortOrder: i + 1, createdById: people.owner, createdAt: ctx.at(addDays(today, -9)) }));
  ["3A", "3B", "4A", "4B", "5A", "5B", "6A", "6B"].forEach((flat, i) => rows.add("landUnit", { ...scope, categoryId: shareCategories[1]!.id, label: `Flat ${flat}`, floor: `Floor ${flat[0]}`, sizeSqft: 1450, sortOrder: i + 1, createdById: people.owner, createdAt: ctx.at(addDays(today, -9)) }));
  const shopBuyers = demoSales.filter(sale => sale.categoryId === shareCategories[0]!.id).map(sale => ({ sale_id: sale.id, buyer: sale.buyerName!, tickets: sale.shares! }));
  const drawnOn = addDays(today, -7), freeShops = shopUnits.map(unit => ({ id: unit.id, label: unit.label! }));
  const lottery = drawUnits({ seed: LAND_DEMO_DRAW_SEED, entries: shopBuyers, units: freeShops });
  const draw = rows.add("landAllocationDraw", { ...scope, categoryId: shareCategories[0]!.id, seed: LAND_DEMO_DRAW_SEED, entries: json({ buyers: shopBuyers, units: freeShops }), results: json(lottery.results), drawnById: people.owner, createdAt: ctx.at(drawnOn, "12:00") });
  for (const row of lottery.results) Object.assign(shopUnits.find(unit => unit.id === row.unit_id)!, { saleId: row.sale_id, drawId: draw.id, allocatedAt: ctx.at(drawnOn, "12:00") });
  const paidUp = demoSales.find(sale => sale.buyerName === "Nadia Rahman")!;
  Object.assign(shopUnits.find(unit => unit.saleId === paidUp.id)!, { handedOverOn: date(addDays(today, -2)), handoverNote: "Keys and meter readings handed over" });
  for (const [title, category, stage, i] of [["Sale agreement with land seller", "sale_agreement", 0, 0], ["Mutation khatian copy", "mutation_khatian", 7, 1], ["Digital survey map", "survey_map", 2, 1], ["Soil test report", "soil_test", 2, 1], ["Concept plan, market and residence", "concept_plan", 3, 2], ["Architectural drawings, set A", "architectural_drawing", 4, 3], ["Lawyer's title opinion", "legal", 7, 4]] as const) {
    const day = after(i, 12) < today ? after(i, 12) : today;
    const fileId = ctx.attach(`${category}.png`, "land_document", people.accountant, drawSlip({ issuer: "Meghna Green Land", title, subtitle: "Placeholder document", amount: 0, stamp: "SAMPLE · DEMO", rows: [["Project", "Meghna Green Land"], ["Document", title], ["Date", day], ["Mouza", "Char Isapur (fictional)"], ["Dag", "000/00"], ["Status", "On file"]] }), ctx.at(day));
    rows.add("landDocument", { ...scope, fileId, title, category, stageId: stages[stage]!.id, documentDate: date(day), note: "Placeholder for demonstration", uploadedById: people.accountant, createdAt: ctx.at(day) });
  }
  // First return to investors from share sale money, shared by what each put in.
  const advanceLeft = (memberId: string) => rows.list("deposit").filter(d => d.memberId === memberId && d.allocate === "advance" && d.status === "confirmed")
    .reduce((n, d) => n + d.amount - rows.list("depositAllocation").filter(a => a.depositId === d.id).reduce((m, a) => m + (a.amount ?? 0), 0), 0);
  const invested = investors.flatMap((member, m) => member ? [{ id: member.id, name: member.name, invested: dues[m]!.reduce((n, due) => n + (due.paidAmount ?? 0), 0) + advanceLeft(member.id) }] : []);
  const paidOn = addDays(today, -5), round = rows.add("landProfitDistribution", { ...scope, title: "First return from share sales", distributedOn: date(paidOn), totalAmount: LAND_DEMO_DISTRIBUTION, accountId: bank, note: "Paid by bank transfer to each investor", createdById: people.owner, createdAt: ctx.at(paidOn, "15:00") });
  for (const row of splitByInvestment(LAND_DEMO_DISTRIBUTION, invested)) {
    const transactionId = newId();
    ctx.move({ id: transactionId, accountId: bank, direction: "money_out", amount: row.amount, at: ctx.at(paidOn, "15:00"), referenceType: LAND_PAYOUT_REFERENCE, referenceId: round.id, description: `First return from share sales · ${row.name}`, by: people.owner, occurredOn: date(paidOn) });
    rows.add("landProfitPayout", { ...scope, distributionId: round.id, memberId: row.id, investedAmount: row.invested, shareBasisPoints: row.basis_points, amount: row.amount, transactionId });
  }
  // An investor who left handed one share and its investment to another investor, paying a fee to the project;
  // the demo investor login has a request to sell waiting for the owner.
  const owes = (m: number) => dues[m]!.reduce((n, due) => n + Math.max(0, due.amount! - (due.waivedAmount ?? 0) - (due.paidAmount ?? 0)), 0);
  const settled = investors.flatMap((member, m) => member && m !== 0 && m !== LAND_DEMO_INVESTOR_LOGIN && owes(m) === 0 ? [{ member, m }] : []);
  const from = settled.find(row => row.member.shares! >= 2), to = settled.find(row => row !== from);
  if (from && to) {
    const share = Math.floor(invested.find(row => row.id === from.member.id)!.invested / from.member.shares!), movedOn = addDays(today, -2);
    const fee = recordIncome(ctx, { source: TRANSFER_FEE_SOURCE, description: `${TRANSFER_FEE_SOURCE}: 1 share from ${from.member.name} to ${to.member.name}, paid by the buyer`, amount: LAND_DEMO_TRANSFER_FEE, day: movedOn, accountId: bank });
    from.member.shares! -= 1; to.member.shares! += 1;
    rows.add("landStakeTransfer", { ...scope, sellerMemberId: from.member.id, buyerMemberId: to.member.id, shares: 1, investedAmount: share, price: Math.round(share * 1.3), feeAmount: LAND_DEMO_TRANSFER_FEE, feePaidBy: "buyer", feeAccountId: bank, feeTransactionId: fee,
      status: "completed", note: "Moving abroad; sold to a fellow investor", requestedById: people.owner, decidedById: people.owner, transferredOn: date(movedOn), createdAt: ctx.at(movedOn, "16:00") });
  }
  const askingId = people.demoInvestor ? investors[LAND_DEMO_INVESTOR_LOGIN] : investors[0];
  if (askingId) rows.add("landStakeTransfer", { ...scope, sellerMemberId: askingId.id, shares: 1, price: 1_250_000, note: "Need funds for a family wedding; happy to sell to anyone the group approves", requestedById: people.demoInvestor ?? people.demoMember, createdAt: ctx.at(addDays(today, -1), "10:30") });
  community(ctx, {
    notices: [["Land registration date", "Registration is planned for next month. Please send your ID copy to the office."], ["Shops and flats are on sale", `${soldShares} shares are sold to ${buyers.length} buyers across the market floor, flats and the penthouse. Investors can refer buyers to the office.`], ["Boundary wall completed", "The first part of the boundary wall is finished."]],
    events: [["Members' meeting on the concept plan", "Final concept plan, share sale progress and the balance to the seller", "Community hall, Mohammadpur", 9], ["Land visit for new share buyers", "Bus leaves the office at 9 am", "Meghna Green Land, Sonargaon", 5, "09:00"], ["Meeting with the lawyer", "Deed search result and registration steps", "Ain Sheba Chambers (demo)", -16, "15:00"]],
    poll: ["How should we use the ground floor?", "The architect needs our decision this month.", "Market", "Parking", "Community hall"],
  });
  // The project's shares are the investors' stake parts; buyers' shares are counted in the share project.
  return { totalShares: investors.reduce((n, member) => n + (member?.shares ?? 0), 0), landSettings: { land_name: "Meghna Green Land", location: "Sonargaon, Narayanganj (demo)", mouza: "Char Isapur (fictional)", dag_numbers: "000/00", khatian: "000", area: 33, area_unit: "decimal", seller_name: "Abdul Gafur (demo)", agreed_price: 10_000_000, booking_date: after(0, 10), planned_uses: ["market", "residential"], sale_launch_date: addDays(today, -28), ...(shareProjectId ? { share_project_id: shareProjectId } : {}) } };
}
