/** Trading, building service billing, payroll and school projects. */
import { randomUUID } from "node:crypto";
import type { PayrollEmployee } from "@prisma/client";
import { addDays, addMonths, date, json, keys, newId, weekday, type DemoContext } from "./core.js";
import { community, recordExpense, recordIncome, recordTransfer } from "./member-ledger.js";
import { ROSTER, demoMobile } from "./roster.js";
import { drawSlip } from "./slips.js";
import { DEFAULT_SETTINGS, monthEnd, salaryRow, workingDates } from "../../modules/payroll/payroll.policy.js";
import { DEFAULT_ATTENDANCE } from "../../modules/payroll/attendance.policy.js";
import { defaultWorkflow } from "../../modules/accounting/workflow.js";
import { gpa, resultGrade, settings as instituteSettings } from "../../modules/institute/institute.policy.js";

const monthOf = (day: string) => day.slice(0, 7);
/** A day inside a month, never after today. */
const inMonth = (ctx: DemoContext, month: string, day: number) => { const value = `${month}-${String(day).padStart(2, "0")}`; return value > ctx.today ? ctx.today : value; };
const recentMonths = (today: string, count: number) => Array.from({ length: count }, (_, i) => monthOf(addMonths(`${monthOf(today)}-01`, i - count + 1)));

export type DocumentCounter = { prefix: string; next: Map<string, number> };

export function accounting(ctx: DemoContext, counter: DocumentCounter) {
  const { rows, scope, people, today } = ctx, by = people.accountant;
  const bank = ctx.account("Petra Traders Current Account", "bank", true), cash = ctx.account("Shop cash", "cash"), months = recentMonths(today, 6);
  const first = `${months[0]}-01`;
  recordIncome(ctx, { source: "Owner's capital", description: "Opening balance", amount: 1_800_000, day: addDays(first, -5), accountId: bank.id });
  recordIncome(ctx, { source: "Owner's capital", description: "Opening shop cash", amount: 150_000, day: addDays(first, -5), accountId: cash.id });
  const store = rows.add("inventoryLocation", { ...scope, name: "Main warehouse", isDefault: true });
  const items = ([["A4 paper, 80 gsm", "ream", 420, 520, 500], ["Notebook, 200 page", "dozen", 610, 780, 260], ["Ball pen box", "box", 230, 310, 420], ["Office file, lever arch", "pcs", 145, 210, 640], ["Printer toner 85A", "pcs", 1_450, 1_950, 90], ["Desktop calculator", "pcs", 540, 760, 130], ["Whiteboard 4x3 ft", "pcs", 2_100, 2_850, 45], ["Stapler, heavy duty", "pcs", 680, 950, 80], ["Office chair", "pcs", 5_600, 7_400, 36], ["Packaging tape", "roll", 55, 85, 900]] as const)
    .map(([name, unit, costPrice, sellPrice, base], i) => {
      const opening = base * 4;
      const item = rows.add("inventoryItem", { ...scope, name, sku: `PT-${101 + i}`, unit, costPrice, sellPrice, quantity: opening, reorderLevel: Math.round(opening / 6), createdAt: ctx.at(addDays(first, -5)) });
      rows.add("stockMovement", { ...scope, itemId: item.id, locationId: store.id, type: "adjustment_increase", quantity: opening, quantityAfter: opening, referenceType: "opening_stock", referenceId: item.id, reason: "Opening stock", createdById: by, createdAt: ctx.at(addDays(first, -5), "12:00") });
      return item;
    });
  const customers = ["Nova Mart", "Rahim Stationery", "Kamal Stores", "Bay Foods Office", "Green Leaf Cafe", "Delta Pharma Sales", "City Supplies", "Harbor Wholesale", "Metro Retail", "Ocean Distributors", "Sunrise Coaching", "Central Library Shop", "Bright Future School", "Lake View Clinic", "Apex Travels", "Shapla Printers", "Orbit IT Solutions", "Mohona Garments"].map((name, i) =>
    rows.add("customer", { ...scope, name, mobile: demoMobile(501 + i), address: `Shop ${3 + i}, ${ROSTER[i]!.address.split(", ")[2]}, Dhaka`, createdAt: ctx.at(addDays(first, -4)) }));

  type Line = { item: number; quantity: number };
  const event = (status: string, at: Date, extra = {}) => ({ status, user_id: by, at: at.toISOString(), ...extra });
  const number = (kind: "quotation" | "order" | "sale", day: string) => {
    const key = `${kind}|${monthOf(day).replace("-", "")}`, value = (counter.next.get(key) ?? 0) + 1;
    counter.next.set(key, value);
    return `${counter.prefix}${{ quotation: "Q", order: "SO", sale: "SI" }[kind]}${day.slice(2, 4)}${day.slice(5, 7)}1${String(value).padStart(3, "0")}`;
  };
  const document = (kind: "quotation" | "order" | "sale", c: number, day: string, lines: Line[], status: string, o: { due?: string; sourceId?: string } = {}) => {
    const customer = customers[c]!, at = ctx.at(day, "11:15");
    const detail = lines.map(l => ({ description: items[l.item]!.name, quantity: l.quantity, unit_price: items[l.item]!.sellPrice!, item_id: items[l.item]!.id, source: "inventory", unit: items[l.item]!.unit, line_total: l.quantity * items[l.item]!.sellPrice! }));
    const subtotal = detail.reduce((n, l) => n + l.line_total, 0), discount = subtotal > 60_000 ? Math.round(subtotal * 0.02) : 0;
    return rows.add("businessDocument", {
      ...scope, customerId: customer.id, customerSnapshot: json({ name: customer.name, mobile: customer.mobile, email: null, address: customer.address, attributes: {} }), kind, number: number(kind, day), status, lines: json(detail), subtotal, discount, total: subtotal - discount, paidAmount: 0,
      documentDate: date(day), dueDate: o.due ? date(o.due) : null, note: "Thank you for your business.", workflow: json(defaultWorkflow), events: json([event("draft", at), ...(status === "draft" ? [] : [event(status, at)])]), sourceId: o.sourceId ?? null, requestKey: randomUUID(), createdById: by, createdAt: at,
      ...(kind === "sale" && status === "issued" ? { stockTracked: true, stockLocationId: store.id } : {}),
    });
  };
  const stock: Array<{ item: number; delta: number; at: Date; ref: string; type: "sale" | "purchase_received"; referenceType: string }> = [];
  const invoice = (n: number, c: number, day: string, paidShare: number, terms: number, sourceId?: string, given?: Line[]) => {
    const lines = given ?? [{ item: n % 10, quantity: [48, 24, 40, 60, 12, 16, 4, 12, 8, 96][n % 10]! }, { item: (n + 3) % 10, quantity: [40, 20, 32, 48, 8, 12, 4, 8, 4, 80][(n + 3) % 10]! }];
    const doc = document("sale", c, day, lines, "issued", { due: addDays(day, terms), sourceId });
    lines.forEach(l => stock.push({ item: l.item, delta: -l.quantity, at: ctx.at(day, "11:16"), ref: doc.id, type: "sale", referenceType: "business_sale" }));
    const amount = Math.round(doc.total * paidShare);
    if (amount > 0) {
      const paidOn = addDays(day, Math.min(terms, 2 + n % 9)) > today ? today : addDays(day, Math.min(terms, 2 + n % 9)), account = n % 4 === 0 ? cash : bank;
      const payment = rows.add("businessPayment", { ...scope, documentId: doc.id, accountId: account.id, accountName: account.name, amount, paymentDate: date(paidOn), reference: n % 4 === 0 ? "Cash" : `Cheque ${7_700_100 + n * 3}`, requestKey: randomUUID(), createdById: by, createdAt: ctx.at(paidOn, "15:30") });
      doc.paidAmount = amount; doc.events = json([...(doc.events as unknown[]), event(amount === doc.total ? "paid" : "partial", ctx.at(paidOn, "15:30"), { amount, payment_id: payment.id })]);
      ctx.move({ accountId: account.id, direction: "money_in", amount, at: ctx.at(paidOn, "15:30"), referenceType: "receivable_payment", referenceId: payment.id, description: `Payment for ${doc.number}`, by, occurredOn: date(paidOn) });
    }
    return doc;
  };
  let n = 0;
  months.forEach((month, mi) => {
    const current = mi === months.length - 1, lastDay = current ? Number(today.slice(8)) : 27;
    for (let k = 0; k < 11; k++, n++) {
      const day = inMonth(ctx, month, 1 + Math.floor((k * Math.max(0, lastDay - 1)) / 10));
      // Old invoices are nearly all settled; recent ones are a mix of paid, part paid and open.
      const paid = current ? [1, 0, 1, 0.5, 0, 1, 0, 1, 0.4, 0, 0][k]! : mi === months.length - 2 ? [1, 1, 0.6, 1, 0, 1, 1, 1, 1, 0.5, 1][k]! : (mi === 2 && k === 7 ? 0.5 : 1);
      invoice(n, (n * 5) % customers.length, day, paid, k % 3 === 0 ? 7 : 15);
    }
    const buy = [(mi * 3) % 10, (mi * 3 + 1) % 10, (mi * 3 + 4) % 10].map(item => ({ item, quantity: Math.round(items[item]!.reorderLevel! * 0.35) || 5 })), day = inMonth(ctx, month, 6);
    const supplier = ["Bashundhara Paper Depot (demo)", "Nawabpur Office Supplies", "Orient Furniture (demo)"][mi % 3]!;
    const vendor = rows.list("vendor").find(v => v.name === supplier) ?? rows.add("vendor", { ...scope, name: supplier, address: "Dhaka (demo)", notes: "Fictional supplier" });
    const total = buy.reduce((sum, l) => sum + l.quantity * items[l.item]!.costPrice!, 0), at = ctx.at(day, "12:40");
    const purchase = rows.add("purchase", { ...scope, vendorId: vendor.id, status: "received", totalAmount: total, accountId: bank.id, stockTracked: true, stockLocationId: store.id, createdById: by, receivedById: by, receivedAt: at, createdAt: ctx.at(addDays(day, -2)) });
    for (const l of buy) { rows.add("purchaseItem", { ...scope, purchaseId: purchase.id, itemId: items[l.item]!.id, quantity: l.quantity, unitCost: items[l.item]!.costPrice!, lineTotal: l.quantity * items[l.item]!.costPrice! }); stock.push({ item: l.item, delta: l.quantity, at, ref: purchase.id, type: "purchase_received", referenceType: "purchase" }); }
    ctx.move({ accountId: bank.id, direction: "money_out", amount: total, at, referenceType: "purchase", referenceId: purchase.id, description: "Purchase received", by });
    recordExpense(ctx, { title: "Shop and warehouse rent", amount: 45_000, day: inMonth(ctx, month, 5), vendor: "Building owner", category: "Rent", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Staff salary", amount: 62_000, day: inMonth(ctx, month, 7), vendor: "Shop staff", category: "Salary", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Delivery van fuel and driver", amount: 9_500 + mi * 350, day: inMonth(ctx, month, 12), vendor: "Delivery", category: "Transport", kind: "services", accountId: cash.id });
  });
  recordExpense(ctx, { title: "Warehouse rack repair", amount: 14_800, day: today, vendor: "Bandhan Engineering", category: "Repair", kind: "services", accountId: cash.id, status: "pending" });
  // The sales pipeline: quotation -> order -> invoice, at every stage.
  const pipeline = (c: number, back: number, lines: Line[], stage: "draft" | "sent" | "accepted" | "rejected" | "order" | "invoice") => {
    const quote = document("quotation", c, addDays(today, -back), lines, stage === "order" || stage === "invoice" ? "converted" : stage, { due: addDays(today, 15 - Math.min(back, 10)) });
    if (stage !== "order" && stage !== "invoice") return;
    const order = document("order", c, addDays(today, -back + 3), lines, stage === "invoice" ? "completed" : "confirmed", { sourceId: quote.id });
    if (stage === "invoice") invoice(1, c, addDays(today, -back + 6), 0.5, 15, order.id, lines);
  };
  pipeline(12, 18, [{ item: 8, quantity: 6 }, { item: 6, quantity: 4 }], "invoice"); pipeline(13, 14, [{ item: 4, quantity: 8 }], "invoice"); pipeline(16, 12, [{ item: 8, quantity: 4 }], "order"); pipeline(3, 9, [{ item: 0, quantity: 60 }], "order");
  pipeline(17, 7, [{ item: 3, quantity: 80 }, { item: 2, quantity: 30 }], "accepted"); pipeline(8, 5, [{ item: 1, quantity: 25 }], "sent"); pipeline(9, 4, [{ item: 0, quantity: 120 }], "sent"); pipeline(5, 16, [{ item: 6, quantity: 5 }], "rejected"); pipeline(14, 0, [{ item: 5, quantity: 12 }], "draft");
  for (const s of stock.sort((a, b) => +a.at - +b.at || b.delta - a.delta)) {
    const item = items[s.item]!; item.quantity! += s.delta;
    if (item.quantity! < 0) throw new Error(`Demo stock is negative for ${item.name}`);
    rows.add("stockMovement", { ...scope, itemId: item.id, locationId: store.id, type: s.type, quantity: s.delta, quantityAfter: item.quantity!, referenceType: s.referenceType, referenceId: s.ref, createdById: by, createdAt: s.at });
  }
  recordTransfer(ctx, { from: cash.id, to: bank.id, amount: 200_000, day: addDays(today, -9), note: "Shop cash deposited to bank" });
  community(ctx, {
    notices: [["Year-end stock count", "The warehouse is closed for the stock count next Friday. Please finish deliveries before that."], ["New price list", "Paper and toner prices changed this month. Use the updated price in every quotation."]],
    events: [["Year-end stock count", "Count every item and match it with the stock list", "Main warehouse", 8, "09:00"], ["Dealer meet", "Meet dealers and present the new office range", "Hotel hall, Motijheel (demo)", 15, "16:00"], ["Monthly sales review", "Sales, collection and overdue customers", "Petra Traders office", -12, "11:00"]],
  });
  return { totalShares: 1, stockManagementEnabled: true };
}

export function billing(ctx: DemoContext) {
  const { rows, scope, people, today } = ctx, by = people.accountant, months = recentMonths(today, 6), first = `${months[0]}-01`;
  const bank = ctx.account("Green View Owners Association", "bank", true), cash = ctx.account("Office cash", "cash");
  const plans = ([["Service charge", 3_000], ["Service charge and parking", 4_000], ["Large flat with parking", 5_500]] as const).map(([name, amount]) => rows.add("billingPlan", { ...scope, name, category: "apartment_community", mode: "fixed", amount, intervalMonths: 1, dueDays: 9, createdAt: ctx.at(addDays(first, -8)) }));
  const flats = ROSTER.map((resident, i) => {
    const unitName = `${"ABCD"[i % 4]}-${Math.floor(i / 4) + 1}`, plan = plans[i % 4 === 3 ? 2 : i % 2]!, created = ctx.at(addDays(first, -6), `11:${10 + i}`);
    const customer = rows.add("customer", { ...scope, name: resident.name, mobile: demoMobile(601 + i), address: `Flat ${unitName}, Green View Tower, Dhaka (demo)`, createdAt: created });
    const unit = rows.add("billingUnit", { ...scope, name: unitName, kind: "flat", createdAt: created });
    const assignment = rows.add("billingAssignment", { ...scope, customerId: customer.id, planId: plan.id, unitId: unit.id, label: `Flat ${unitName}`, startDate: date(first), createdAt: created });
    return { customer, plan, assignment, unitName };
  });
  const latest: Array<ReturnType<typeof rows.add<"billingInvoice">>> = [];
  flats.forEach((flat, i) => {
    // How many recent months are unpaid: mostly none, some the current one, a few long overdue.
    const unpaid = i % 12 === 11 ? 4 : i % 9 === 5 ? 2 : i % 3 === 1 ? 1 : 0, ahead = i % 10 === 0;
    months.forEach((month, mi) => {
      const start = `${month}-01`, issued = ctx.at(start, "08:00"), remaining = months.length - mi, settled = remaining > unpaid, amount = flat.plan.amount!;
      const invoice = rows.add("billingInvoice", {
        ...scope, customerId: flat.customer.id, assignmentId: flat.assignment.id, periodStart: date(start), number: `BILL-${randomUUID().toUpperCase()}`, customerSnapshot: json({ name: flat.customer.name, mobile: flat.customer.mobile, email: null, address: flat.customer.address, attributes: {} }),
        lines: json([{ description: `${flat.plan.name} · Flat ${flat.unitName} · ${month}`, quantity: 1, unit_price: amount, line_total: amount }]), subtotal: amount, total: amount, paidAmount: 0, invoiceDate: date(start), dueDate: date(addDays(start, 9)),
        policy: json({ grace_days: 0, late_fee_type: "none", late_fee_value: 0, plan_id: flat.plan.id, category: flat.plan.category, installment_number: null }), ...keys({ month, i }), createdById: by, createdAt: issued,
      });
      if (mi === months.length - 1) latest.push(invoice);
      if (!settled) return;
      const last = mi === months.length - 1, day = last && i % 7 === 0 ? today : inMonth(ctx, month, 3 + (i + mi) % 12), extra = last && ahead ? amount : 0, method = (["bkash", "cash", "bank", "nagad", "cheque"] as const)[(i + mi) % 5]!, account = method === "cash" ? cash : bank;
      const payment = rows.add("billingPayment", { ...scope, customerId: flat.customer.id, accountId: account.id, amount: amount + extra, remainingAmount: extra, method, paymentDate: date(day), reference: method === "cash" ? null : `${method.toUpperCase()}-DEMO-${1000 + i * 10 + mi}`, ...keys({ pay: month, i }), createdById: by, createdAt: ctx.at(day, `${11 + i % 6}:20`) });
      rows.add("billingAllocation", { ...scope, invoiceId: invoice.id, paymentId: payment.id, amount, createdAt: payment.createdAt });
      invoice.paidAmount = amount;
      ctx.move({ accountId: account.id, direction: "money_in", amount: amount + extra, at: payment.createdAt as Date, referenceType: "billing_payment", referenceId: payment.id, description: `Billing collection: ${flat.customer.name}`, by, occurredOn: date(day) });
    });
  });
  months.forEach((month, mi) => {
    if (mi === months.length - 1 && Number(today.slice(8)) < 16) return;
    recordExpense(ctx, { title: "Security guards", amount: 42_000, day: inMonth(ctx, month, 15), vendor: "Shield Security (demo)", category: "Security", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Lift maintenance", amount: 8_500, day: inMonth(ctx, month, 16), vendor: "Skyline Elevators (demo)", category: "Maintenance", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Cleaning staff", amount: 12_000, day: inMonth(ctx, month, 16), vendor: "Building staff", category: "Cleaning", kind: "services", accountId: cash.id });
  });
  for (const [i, kind, amount, reason] of [[5, "waiver", 1_500, "No water supply for 6 days"], [11, "credit_note", 1_000, "Parking space was under repair"]] as const)
    rows.add("billingAdjustment", { ...scope, customerId: flats[i]!.customer.id, invoiceId: latest[i]!.id, kind, amount, reason, ...keys({ i, kind }), createdById: by, createdAt: ctx.at(addDays(today, -1)) });
  for (const [i, category, description, urgent, status, assignedTo, back] of [[5, "Lift", "Lift stopped between the 4th and 5th floor", true, "open", null, 0], [2, "Water", "No water in the kitchen since morning", false, "progress", "Babul, plumber", 1], [3, "Cleaning", "Garbage was not collected from the 1st floor", false, "open", null, 1], [9, "Billing", "Parking charge needs a second look", false, "progress", "Accounts desk", 3], [0, "Security", "Gate light is not working", false, "resolved", "Kalam, electrician", 8], [17, "Generator", "Generator noise after 11 pm", false, "resolved", "Maintenance team", 12]] as const)
    rows.add("billingComplaint", { ...scope, customerId: flats[i]!.customer.id, category, description, urgent, status, assignedTo, resolvedAt: status === "resolved" ? ctx.at(addDays(today, -back + 2)) : null, ...keys({ description }), createdById: by, createdAt: ctx.at(addDays(today, -back), "09:20") });
  recordExpense(ctx, { title: "Generator diesel, 80 litre", amount: 8_720, day: addDays(today, -6), vendor: "City Filling Station (demo)", category: "Generator", kind: "services", accountId: cash.id });
  recordExpense(ctx, { title: "Water pump repair", amount: 16_500, day: addDays(today, -1), vendor: "Bandhan Engineering", category: "Maintenance", kind: "services", accountId: bank.id, status: "pending" });
  recordTransfer(ctx, { from: cash.id, to: bank.id, amount: 25_000, day: addDays(today, -4), note: "Cash collection deposited to bank" });
  community(ctx, {
    notices: [["Lift maintenance on Friday", "Lift 1 will be closed from 10 am to 1 pm for its monthly service."], ["Service charge for this month", "Please pay by the 10th. You can pay by bKash, Nagad, bank or at the office."], ["Water tank cleaning", "Store some water: supply will stop for three hours on Saturday morning."]],
    events: [["Annual general meeting", "Yearly accounts, new committee and the parking rules", "Rooftop hall, Green View Tower", 12, "18:00"], ["Water tank cleaning", "Supply stops for three hours", "Green View Tower", 3, "08:00"], ["Fire safety drill", "How to use the extinguishers and the fire stairs", "Ground floor", -14, "10:00"]],
  });
  return { totalShares: 1, billingSettings: { category: "apartment_community", automatic_advance: true } };
}

export function payroll(ctx: DemoContext) {
  const { rows, scope, people, today } = ctx, by = people.accountant, months = recentMonths(today, 6), account = ctx.account("Payroll Account", "bank", true);
  rows.add("payrollConfiguration", { ...scope, settings: json(DEFAULT_SETTINGS) } as never);
  rows.add("payrollAttendanceConfiguration", { ...scope, settings: json({ ...DEFAULT_ATTENDANCE, officeName: "Nesta Services, Banani (demo)", latitude: 23.7937, longitude: 90.4066 }) } as never);
  const staff: Array<[string, string, string, number]> = [["Arif Mahmud", "General Manager", "Management", 85_000], ["Sultana Razia", "HR Manager", "People", 58_000], ["Tareq Aziz", "Finance Manager", "Finance", 62_000], ["Mehedi Hasan", "Accounts Officer", "Finance", 34_000], ["Nadia Islam", "HR Executive", "People", 32_000], ["Rakib Uddin", "Senior Developer", "Technology", 72_000], ["Sadia Afrin", "UI Designer", "Technology", 48_000], ["Fahim Shahriar", "Mobile Developer", "Technology", 55_000], ["Jahid Hasan", "QA Engineer", "Technology", 42_000], ["Moumita Roy", "Support Lead", "Support", 38_000], ["Shakil Khan", "Support Executive", "Support", 26_000], ["Ritu Akter", "Support Executive", "Support", 26_000],
    ["Polash Mia", "Sales Manager", "Sales", 52_000], ["Tania Sultana", "Sales Executive", "Sales", 28_000], ["Sumon Ali", "Sales Executive", "Sales", 28_000], ["Hasib Rahman", "Digital Marketer", "Sales", 36_000], ["Rubel Hossain", "Driver", "Operations", 20_000], ["Kohinoor Begum", "Office Assistant", "Operations", 18_000], ["Alamgir Kabir", "Store Keeper", "Operations", 24_000], ["Shuvo Dey", "Site Supervisor", "Operations", 35_000], ["Mim Chowdhury", "Receptionist", "Operations", 24_000], ["Belal Ahmed", "Security Guard", "Operations", 17_000], ["Oishi Barua", "Junior Developer", "Technology", 30_000], ["Nayeem Siddique", "Intern Developer", "Technology", 15_000]];
  const employees = staff.map(([name, designation, department, basic], i) => {
    const probation = i >= 22, joined = probation ? `${months[4]}-01` : `${Number(today.slice(0, 4)) - 1 - i % 4}-${String(1 + i % 12).padStart(2, "0")}-01`;
    return rows.add("payrollEmployee", { ...scope, name, mobile: demoMobile(701 + i).slice(3), designation, department, joiningDate: date(joined), basic, medical: 1_500, transport: 2_000, pfMember: !probation, status: probation ? "probation" : "active", probationCompletedOn: probation ? null : date(addMonths(joined, 6)), createdAt: ctx.at(addDays(`${months[0]}-01`, -10), `10:${10 + i}`) });
  });
  const audit = (action: string, actorId: string, at: Date) => ({ action, actor: actorId === people.owner ? "Owner" : "Accounts", actorId, at: at.toISOString() });
  const leaves = ([[4, "Casual", 24, 1, "Family programme", "approved"], [9, "Sick", 17, 2, "Fever", "approved"], [13, "Annual", -4, 3, "Village visit", "pending"], [18, "Casual", -1, 1, "Bank work", "pending"], [15, "Annual", 40, 2, "Short trip", "approved"]] as const).map(([e, type, back, days, reason, status]) => {
    const dates = workingDates(addDays(today, -back), days);
    return rows.add("payrollLeave", { ...scope, employeeId: employees[e]!.id, type, startDate: date(dates[0]!), endDate: date(dates[dates.length - 1]!), workingDates: dates, days, reason, status, createdById: by, ...(status === "approved" ? { decidedById: people.owner, decidedAt: ctx.at(addDays(dates[0]!, -1)) } : {}), createdAt: ctx.at(addDays(dates[0]!, -3)) });
  });
  const marks: Array<{ e: number; date: Date; status: string; checkIn: Date | null; checkOut: Date | null }> = [];
  for (let back = 45; back >= 0; back--) {
    const day = addDays(today, -back);
    if (weekday(day) === 5) continue;
    employees.forEach((employee, e) => {
      if (day < (employee.joiningDate as Date).toISOString().slice(0, 10) || leaves.some(l => l.status === "approved" && l.employeeId === employee.id && (l.workingDates as string[]).includes(day))) return;
      const roll = (e * 7 + back * 11) % 41, status = roll === 0 ? "absent" : roll < 5 ? "late" : roll === 9 ? "half_day" : "present";
      const at = (time: string) => { const value = new Date(`${day}T${time}:00+06:00`); return value > ctx.now ? null : value; };
      const checkIn = status === "absent" ? null : at(status === "late" ? `09:${25 + e % 30}` : `08:${40 + e % 19}`);
      if (back === 0 && (!checkIn || status === "absent")) return; // the working day is still open
      const checkOut = checkIn ? at(status === "half_day" ? "13:30" : `18:${10 + e % 45}`) : null;
      marks.push({ e, date: date(day), status, checkIn, checkOut });
      rows.add("payrollAttendance", { ...scope, employeeId: employee.id, date: date(day), status, checkIn, checkOut, source: status === "absent" ? "manual" : "phone", officeVerified: status !== "absent", history: json([audit(status === "absent" ? "Marked absent" : "Checked in", by, checkIn ?? ctx.at(day, "18:30"))]), createdAt: checkIn ?? ctx.at(day, "18:30") });
    });
  }
  const runs = months.map((month, mi) => {
    const list = employees.filter(e => monthOf((e.joiningDate as Date).toISOString()) <= month);
    const lines = list.map(e => salaryRow({ advance: 0, revision: 0, ...e } as unknown as PayrollEmployee, month, DEFAULT_SETTINGS, leaves.filter(l => l.employeeId === e.id).map(l => ({ type: l.type, status: l.status!, workingDates: l.workingDates as string[] })), [], marks.filter(k => employees[k.e] === e)));
    return { month, paid: mi < months.length - 1, lines, net: lines.reduce((n, l) => n + l.net, 0) };
  });
  const paidRuns = runs.filter(r => r.paid);
  recordIncome(ctx, { source: "Company funding", description: "Opening balance", amount: Math.ceil((paidRuns.reduce((n, r) => n + r.net, 0) + runs[runs.length - 1]!.net) / 100_000 + 3) * 100_000, day: addDays(`${months[0]}-01`, -8), accountId: account.id });
  const category = rows.add("expenseCategoryDef", { ...scope, name: "Payroll & reimbursements" });
  for (const run of runs) {
    const paidDay = addDays(monthEnd(run.month), 1), at = ctx.at(run.paid ? paidDay : today, "12:00"), id = newId();
    let posting: object | undefined;
    if (run.paid) {
      const title = `Salary · ${run.month}`, movementId = newId();
      const expense = rows.add("expense", { ...scope, title, amount: run.net, category: "services", categoryDefId: category.id, status: "paid", accountId: account.id, paidAccountId: account.id, createdById: by, approvedById: people.owner, disbursedById: by, paidAt: at, expenseDate: date(paidDay), createdAt: at });
      ctx.move({ id: movementId, accountId: account.id, direction: "money_out", amount: run.net, at, referenceType: "payroll_salary", referenceId: id, description: title, by, occurredOn: date(paidDay) });
      posting = { id: randomUUID(), accountId: account.id, accountName: account.name, amount: run.net, paidAt: at.toISOString(), ledgerTransactionIds: [movementId], expenseId: expense.id };
    }
    rows.add("payrollRun", { ...scope, id, month: run.month, status: run.paid ? "paid" : "prepared", rows: json(run.lines), settingsSnapshot: json(DEFAULT_SETTINGS), createdById: by, ...(run.paid ? { checkedById: by, approvedById: people.owner, posting: json(posting), paidAt: at } : {}), history: json([audit("Prepared", by, at), ...(run.paid ? [audit("Checked", by, at), audit("Approved", people.owner, at), audit("Paid", by, at)] : [])]), createdAt: at });
    if (run.paid) for (const l of run.lines) if (l.pf) rows.add("payrollPFEntry", { ...scope, employeeId: l.employeeId, runId: id, source: "run", own: l.pf, company: l.companyPF, profit: 0, createdAt: at });
  }
  employees.forEach((e, i) => { if (e.pfMember) rows.add("payrollPFEntry", { ...scope, employeeId: e.id, source: "opening", own: e.basic * (1 + i % 4), company: e.basic * (1 + i % 4), profit: Math.round(e.basic * (1 + i % 4) * 0.08), createdAt: ctx.at(addDays(`${months[0]}-01`, -8)) }); });
  for (const [e, kind, amount, note] of [[12, "Conveyance", 1_850, "Client visits, Gazipur and Savar"], [16, "Food", 640, "Lunch on delivery duty"], [15, "Mobile", 500, "Campaign call bundle"]] as const) {
    const at = ctx.at(addDays(today, -2)), receiptName = `bill-${kind.toLowerCase()}.png`;
    const receiptFileId = ctx.attach(receiptName, "payroll_receipt", by, drawSlip({ issuer: "Employee expense bill", title: `${kind} bill`, subtitle: "Reimbursement", amount, stamp: "FOR APPROVAL · DEMO", rows: [["Date", addDays(today, -2)], ["Employee", staff[e]![0]], ["Department", staff[e]![2]], ["Details", note]] }), at);
    rows.add("payrollBill", { ...scope, employeeId: employees[e]!.id, category: kind, amount, date: date(addDays(today, -2)), note, receiptFileId, receiptName, receiptType: "image/png", status: "submitted", history: json([audit("Submitted", by, at)]), createdById: by, createdAt: at });
  }
  const petty = ctx.account("Petty cash", "cash").id, office = ctx.account("Office Expense Account", "bank").id, opening = addDays(`${months[0]}-01`, -8);
  recordIncome(ctx, { source: "Company funding", description: "Office expense funding", amount: 900_000, day: opening, accountId: office });
  recordTransfer(ctx, { from: office, to: petty, amount: 90_000, day: addDays(opening, 1), note: "Petty cash" });
  months.forEach((month, mi) => {
    recordExpense(ctx, { title: "Office rent", amount: 85_000, day: inMonth(ctx, month, 5), vendor: "Building owner", category: "Office rent", kind: "services", accountId: office });
    recordExpense(ctx, { title: "Electricity and internet", amount: 21_400 + mi * 650, day: inMonth(ctx, month, 10), vendor: "Utility bills", category: "Utilities", kind: "services", accountId: office });
    recordExpense(ctx, { title: "Tea, snacks and cleaning", amount: 9_200 + mi * 180, day: inMonth(ctx, month, 12), vendor: "Office supplies", category: "Office running cost", kind: "services", accountId: petty });
  });
  recordExpense(ctx, { title: "Two laptops for new developers", amount: 148_000, day: addDays(today, -1), vendor: "Orbit IT Solutions (demo)", category: "Equipment", kind: "materials", accountId: office, status: "pending" });
  community(ctx, {
    notices: [["Salary date this month", "Salary will be paid on the 1st. Please send your bills before the 28th."], ["Leave balance", "Check your remaining casual and annual leave in the app before the year ends."], ["New attendance rule", "Check in from the office before 9:15 am. Ask HR to record field visits."]],
    events: [["Annual staff dinner", "Dinner, awards and long service gifts", "Banani Club hall (demo)", 14, "19:00"], ["Performance review week", "Each team lead meets their members", "Meeting room 2", 6, "10:00"], ["Provident fund briefing", "How your PF grows and when you can withdraw", "Training room", -11, "15:00"]],
    poll: ["Where should the staff picnic be?", "Vote before the end of the week.", "Gazipur resort", "Padma riverside", "Cumilla"],
  });
  return { totalShares: 1 };
}

export function institute(ctx: DemoContext, teachers: Array<{ id: string; name: string }>) {
  const { rows, scope, people, today } = ctx, by = people.accountant, year = today.slice(0, 4), months = recentMonths(today, 4);
  const settings = instituteSettings({ subtype: "school", group_label: "Class", academic_year: year, timezone: "Asia/Dhaka", week_off_days: [5, 6], attendance_mode: "daily", attendance_reminder_after_min: 30, grading: "bd_gpa5", show_position_default: true, fee_due_day: 10, family_can_pay_online: false });
  const bank = ctx.account("Bright Future School Fund", "bank", true), cash = ctx.account("Office cash", "cash");
  teachers.forEach(t => rows.add("projectMembership", { ...scope, userId: t.id, role: "teacher" }));
  const subjects = [["BN", "Bangla"], ["EN", "English"], ["MATH", "Mathematics"], ["SCI", "Science"], ["BGS", "Bangladesh Studies"]].map(([code, name], i) => rows.add("instituteSubject", { ...scope, code: code!, name: name!, components: json([{ key: "mcq", label: "MCQ", max: 30 }, { key: "written", label: "Written", max: 70 }]), passPercent: 33, createdAt: ctx.at(`${year}-01-02`, `10:0${i}`) }));
  const names = ["Ayaan Ahmed", "Raisa Haque", "Tahmid Hasan", "Nuha Karim", "Arham Islam", "Zara Khan", "Safwan Alam", "Anushka Das", "Mahir Hossain", "Lamia Rahman", "Ishan Saha", "Sumaiya Akter", "Rayan Chowdhury", "Fariha Latif", "Nafis Rahman", "Tasnim Ullah", "Abrar Mostafa", "Samira Bari", "Rafsan Huda", "Mehrin Khanam", "Adib Rahman", "Sara Haque", "Yasir Rana", "Tanisha Islam", "Farhan Hasan", "Jarin Islam", "Rohan Kashem", "Maisha Azam", "Pranto Barua", "Nabila Amin", "Kazi Rahat", "Humaira Hakim", "Sakib Rahman", "Prova Das", "Tahsin Alam", "Orin Karim"];
  const guardianStudent: string[] = [];
  const groups = [6, 7, 8].map((level, g) => {
    const group = rows.add("instituteGroup", { ...scope, name: `Class ${level}`, section: "A", academicYear: year, createdAt: ctx.at(`${year}-01-02`, `11:0${g}`) });
    const students = names.slice(g * 12, g * 12 + 12).map((name, i) => rows.add("instituteStudent", { ...scope, name, rollNo: String(i + 1), studentCode: `BFS-${year}-${level}${String(i + 1).padStart(2, "0")}`, groupId: group.id, joinedOn: date(`${year}-01-05`), createdAt: ctx.at(`${year}-01-05`) }));
    subjects.forEach((subject, s) => rows.add("instituteTeacherAssignment", { ...scope, userId: teachers[s]!.id, groupId: group.id, subjectId: subject.id, isClassTeacher: s === g }));
    // Each period shifts by class, so no teacher is in two rooms at once.
    for (let day = 0; day < 5; day++) for (let period = 0; period < 4; period++) {
      const s = (period + g + day) % 5;
      rows.add("instituteRoutineSlot", { ...scope, groupId: group.id, weekday: day, startsAt: `${String(9 + period).padStart(2, "0")}:00`, endsAt: `${String(9 + period).padStart(2, "0")}:45`, subjectId: subjects[s]!.id, teacherUserId: teachers[s]!.id, room: `Room ${201 + g}`, effectiveFrom: date(`${months[0]}-01`) });
    }
    for (let back = 21; back >= 0; back--) {
      const day = addDays(today, -back);
      if ([5, 6].includes(weekday(day)) || (back === 0 && ctx.now < new Date(`${day}T09:45:00+06:00`))) continue;
      const sheet = rows.add("instituteAttendanceSheet", { ...scope, groupId: group.id, date: date(day), session: 1, savedById: teachers[g]!.id, savedAt: ctx.at(day, "09:15") });
      students.forEach((s, i) => { const roll = (i * 5 + back * 7 + g) % 23; rows.add("instituteAttendanceMark", { ...scope, sheetId: sheet.id, studentId: s.id, status: roll === 0 || roll === 11 ? "absent" : roll === 4 ? "late" : "present" }); });
    }
    const plan = rows.add("instituteFeePlan", { ...scope, groupId: group.id, name: "Monthly tuition", amount: 1_800 + g * 200, cycle: "monthly", dueDay: 10 });
    students.forEach((student, i) => months.forEach((month, mi) => {
      const age = months.length - 1 - mi, behind = i === 11 ? 3 : i % 5 === 3 ? 1 : 0, paid = age >= behind && !(age === 0 && i % 4 === 2), at = ctx.at(inMonth(ctx, month, 4 + i % 9), "11:30");
      const invoice = rows.add("instituteFeeInvoice", { ...scope, studentId: student.id, planId: plan.id, period: month, amount: plan.amount, paidAmount: paid ? plan.amount : 0, dueOn: date(`${month}-10`), status: paid ? "paid" : "open", createdAt: ctx.at(`${month}-01`, "08:00") });
      if (!paid) return;
      const method = (["cash", "bkash", "bank"] as const)[(i + mi) % 3]!, account = method === "cash" ? cash : bank, paymentId = newId(), receiptId = newId(), receiptNo = `INS-${paymentId}`;
      rows.add("instituteFeePayment", { ...scope, id: paymentId, studentId: student.id, invoiceIds: [invoice.id], amount: plan.amount, method, trxId: method === "cash" ? null : `DEMO${g}${String(i).padStart(2, "0")}${month.replace("-", "")}`, submittedBy: by, status: "verified", verifiedBy: by, receiptId, accountId: account.id, createdAt: at, updatedAt: at });
      rows.add("instituteFeeReceipt", { ...scope, id: receiptId, studentId: student.id, paymentId, receiptNo, amount: plan.amount, method, issuedBy: by, createdAt: at });
      rows.add("instituteDocument", { ...scope, studentId: student.id, category: "receipt", title: `Receipt ${receiptNo}`, receiptId, visibleFrom: at, createdAt: at });
      ctx.move({ accountId: account.id, direction: "money_in", amount: plan.amount, at, referenceType: "institute_fee_payment", referenceId: paymentId, description: "Institute fee receipt", by });
    }));
    guardianStudent.push(students[0]!.id);
    return { group, students };
  });
  // The demo member is also a parent here, so the guardian portal has a child to show.
  rows.add("projectMembership", { ...scope, userId: people.demoMember, role: "member" });
  rows.add("instituteGuardianLink", { ...scope, studentId: guardianStudent[0]!, userId: people.demoMember, relation: "Father", isPrimary: true });

  const examStart = addDays(today, -32), published = ctx.at(addDays(today, -15));
  const exam = rows.add("instituteExam", { ...scope, name: "Second Term Examination", groupIds: groups.map(g => g.group.id), subjectIds: subjects.map(s => s.id), startsOn: date(examStart), endsOn: date(addDays(examStart, 7)), grading: null, createdAt: ctx.at(addDays(examStart, -10)) });
  groups.forEach(({ group, students }, g) => {
    const scores = students.map(() => [] as number[]);
    subjects.forEach((subject, s) => {
      const sheet = rows.add("instituteMarkSheet", { ...scope, examId: exam.id, groupId: group.id, subjectId: subject.id, authorUserId: teachers[s]!.id, status: "submitted" });
      students.forEach((student, i) => {
        const total = i === 11 && s === 2 ? 28 : 48 + (i * 17 + s * 11 + g * 7) % 47, mcq = Math.round(total * 0.3);
        scores[i]!.push(total); rows.add("instituteMark", { ...scope, sheetId: sheet.id, studentId: student.id, components: json({ mcq, written: total - mcq }) });
      });
    });
    const results = students.map((student, i) => ({ student_id: student.id, exam_name: exam.name, total: scores[i]!.reduce((a, b) => a + b, 0), ...resultGrade(scores[i]!, settings.grading, scores[i]!.map(v => v < 33)), subjects: subjects.map((s, k) => ({ name: s.name, total: scores[i]![k]!, grade: gpa(scores[i]![k]!).grade })) }));
    const order = results.filter(r => r.passed).sort((a, b) => (b.gpa ?? 0) - (a.gpa ?? 0) || b.total - a.total);
    let rank = 0, previous = "";
    const positions = new Map(order.map(r => { const key = `${r.gpa}:${r.total}`; if (key !== previous) { rank++; previous = key; } return [r.student_id, rank]; }));
    const publication = rows.add("instituteResultPublication", { ...scope, examId: exam.id, groupId: group.id, version: 1, showPosition: true, snapshot: json(results.map(r => ({ ...r, ...(positions.has(r.student_id) ? { position: positions.get(r.student_id) } : {}) }))), publishedBy: people.owner, createdAt: published });
    students.forEach(s => rows.add("instituteDocument", { ...scope, studentId: s.id, category: `result:${exam.id}`, title: `${exam.name} · Report card`, publicationId: publication.id, visibleFrom: published, createdAt: published }));
  });
  for (const [kind, title, body, back] of [["notice", "Parents' meeting on Thursday", "Please meet the class teacher between 10 am and 1 pm to discuss the second term result.", 6], ["homework", "Mathematics: exercise 4.2", "Complete problems 1 to 12 in the class notebook.", 1]] as const) {
    const at = ctx.at(addDays(today, -back), "13:00"), post = rows.add("institutePost", { ...scope, kind, title, body, authorUserId: teachers[2]!.id, groupIds: groups.map(g => g.group.id), fileIds: [], sentAt: at, dueOn: kind === "homework" ? date(addDays(today, 2)) : null, createdAt: at });
    rows.add("institutePostRecipient", { ...scope, postId: post.id, studentId: guardianStudent[0]!, userId: people.demoMember, deliveredAt: at });
  }
  recordIncome(ctx, { source: "School fund", description: "Opening balance", amount: 250_000, day: addDays(`${months[0]}-01`, -3), accountId: bank.id });
  months.forEach((month, mi) => {
    recordExpense(ctx, { title: "Electricity and internet", amount: 7_800 + mi * 300, day: inMonth(ctx, month, 14), vendor: "Utility bills", category: "Utilities", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Cleaning and guard", amount: 16_000, day: inMonth(ctx, month, 15), vendor: "School staff", category: "Staff", kind: "services", accountId: bank.id });
    recordExpense(ctx, { title: "Chalk, markers and paper", amount: 3_450 + mi * 120, day: inMonth(ctx, month, 16), vendor: "Rahim Stationery", category: "Stationery", kind: "materials", accountId: cash.id });
  });
  recordExpense(ctx, { title: "Exam paper and printing", amount: 9_800, day: addDays(today, -12), vendor: "Shapla Printers", category: "Examination", kind: "services", accountId: bank.id });
  recordExpense(ctx, { title: "Library books", amount: 14_500, day: addDays(today, -4), vendor: "Boi Ghor (demo)", category: "Library", kind: "materials", accountId: bank.id });
  recordExpense(ctx, { title: "Science lab equipment", amount: 32_000, day: addDays(today, -1), vendor: "Edu Lab Supplies (demo)", category: "Laboratory", kind: "materials", accountId: bank.id, status: "pending" });
  recordTransfer(ctx, { from: cash.id, to: bank.id, amount: 15_000, day: addDays(today, -3), note: "Fee cash deposited to bank" });
  community(ctx, {
    notices: [["Parents' meeting on Thursday", "Please meet the class teacher between 10 am and 1 pm."], ["Second term results published", "Report cards are ready in the app."]],
    events: [["Annual sports day", "Races, football and prize giving", "School playground", 11, "09:00"], ["Parents' meeting", "Second term results and attendance", "Classrooms", 5, "10:00"], ["Science fair", "Projects by classes 6 to 8", "School hall", -13, "10:00"]],
  });
  return { totalShares: 1, instituteSettings: settings };
}
