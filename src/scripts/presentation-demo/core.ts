import { createHash, randomUUID } from "node:crypto";
import { Prisma, type TransactionDirection } from "@prisma/client";

/* ---------- dates: every demo date is relative to the day the command runs ---------- */
export const DAY = 86_400_000;
export const date = (value: string) => new Date(`${value}T00:00:00.000Z`);
export const iso = (value: Date) => value.toISOString().slice(0, 10);
export const addDays = (value: string, days: number) => iso(new Date(+date(value) + days * DAY));
export function addMonths(value: string, months: number) {
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return iso(new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))));
}
export const dhakaToday = (now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
export const weekday = (value: string) => date(value).getUTCDay();

export const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const newId = () => `c${randomUUID().replace(/-/g, "").slice(0, 24)}`;
export const keys = (payload: unknown) => ({ requestKey: randomUUID(), requestHash: hash(payload) });

/* ---------- rows: collected in memory, checked, then written in one transaction ---------- */
export type Model = Uncapitalize<Prisma.ModelName>;
type CreateData<M extends Model> = Prisma.TypeMap["model"][Capitalize<M>]["operations"]["createMany"]["args"]["data"];
export type Row<M extends Model> = Exclude<CreateData<M>, readonly unknown[]>;

/** Parents before children, so foreign keys always resolve. */
const WRITE_ORDER = [
  "account", "upload", "vendor", "expenseCategoryDef", "incomeCategory", "customer", "inventoryLocation", "inventoryItem", "member", "projectMembership",
  "transfer", "schedule", "due", "duePenaltyEntry", "deposit", "depositAllocation", "receipt", "expense", "accountTransaction",
  "memberCallLog", "paymentCommitment", "memberRecognition", "projectNotice", "projectEvent", "poll", "pollOption", "pollVote",
  "landStage", "landShareCategory", "landShareSale", "landSaleInstallment", "landLink", "landDocument", "landProfitDistribution", "landProfitPayout",
  "landAllocationDraw", "landUnit", "landStakeTransfer",
  "constructionPhase", "constructionCostHead", "constructionBoq", "constructionCostAllocation", "constructionContractor", "constructionContract", "constructionRunningBill",
  "constructionSupplierBill", "constructionLaborEntry", "constructionPayment", "constructionMaterialEntry", "constructionWasteLimit", "constructionChangeOrder", "constructionSiteLog",
  "businessDocument", "businessPayment", "purchase", "purchaseItem", "stockMovement",
  "billingPlan", "billingUnit", "billingAssignment", "billingInvoice", "billingPayment", "billingAllocation", "billingAdjustment", "billingComplaint",
  "payrollConfiguration", "payrollAttendanceConfiguration", "payrollEmployee", "payrollRun", "payrollPFEntry", "payrollLeave", "payrollBill", "payrollAttendance",
  "instituteSubject", "instituteGroup", "instituteStudent", "instituteGuardianLink", "instituteTeacherAssignment", "instituteRoutineSlot", "instituteAttendanceSheet", "instituteAttendanceMark",
  "instituteFeePlan", "instituteFeeInvoice", "instituteFeePayment", "instituteFeeReceipt", "instituteExam", "instituteMarkSheet", "instituteMark", "instituteResultPublication",
  "institutePost", "institutePostRecipient", "instituteDocument", "activity",
] as const satisfies readonly Model[];

export class Rows {
  private readonly tables = new Map<Model, object[]>();
  /** The returned object is the stored one: later changes to it are what gets written. */
  add<M extends (typeof WRITE_ORDER)[number]>(model: M, row: Row<M>): Row<M> & { id: string } {
    const stored = (model === "payrollConfiguration" || model === "payrollAttendanceConfiguration" ? { ...(row as object) } : { id: newId(), ...(row as object) }) as Row<M> & { id: string };
    const table = this.tables.get(model);
    if (table) table.push(stored); else this.tables.set(model, [stored]);
    return stored;
  }
  list<M extends (typeof WRITE_ORDER)[number]>(model: M) { return (this.tables.get(model) ?? []) as Array<Row<M> & { id: string }>; }
  counts() { return Object.fromEntries(WRITE_ORDER.filter(m => this.tables.has(m)).map(m => [m, this.tables.get(m)!.length])); }
  async write(tx: Prisma.TransactionClient) {
    for (const model of WRITE_ORDER) {
      const rows = this.tables.get(model) ?? [];
      const delegate = tx[model] as unknown as { createMany(args: { data: object[] }): Promise<unknown> };
      for (let i = 0; i < rows.length; i += 500) await delegate.createMany({ data: rows.slice(i, i + 500) });
    }
  }
}

/* ---------- context handed to each project builder ---------- */
export type People = { owner: string; accountant: string; approver: string; demoMember: string;
  /** The separate land investor login (--investor-email), when one was asked for. */
  demoInvestor?: string };
export type DemoFile = { storageKey: string; buffer: Buffer; contentType: string };
export type Movement = {
  accountId: string; direction: TransactionDirection; amount: number; at: Date; referenceType: string; referenceId: string; description: string; by: string;
  /** Both sides of a transfer are stored as "transfer"; this marks the receiving account. */
  transferIn?: boolean;
  id?: string; occurredOn?: Date; incomeSource?: string; incomeCategoryId?: string;
};

export class DemoContext {
  readonly rows = new Rows();
  readonly files: DemoFile[] = [];
  private readonly movements: Movement[] = [];
  readonly scope: { tenantId: string; projectId: string };
  /** Other demo projects this one feeds, such as the fund project a land project's share buyers join. */
  links: { shareProjectId?: string } = {};
  constructor(tenantId: string, projectId: string, readonly people: People, readonly today: string, readonly now: Date) { this.scope = { tenantId, projectId }; }

  /** Dhaka wall-clock time on a day, never later than the moment the command runs. */
  at(day: string, time = "11:00") { return new Date(Math.min(+new Date(`${day}T${time}:00+06:00`), +this.now - 60_000)); }

  account(name: string, type: "bank" | "cash", isDefault = false) {
    return this.rows.add("account", { ...this.scope, name, type, isDefault, balance: 0, ...(type === "bank" ? { bankName: "Nesta Demo Bank", accountName: name, accountNumber: "DEMO-000-0001", branchName: "Dhanmondi (demo)" } : {}), createdAt: this.at(addMonths(this.today, -7)) });
  }

  move(input: Movement) { this.movements.push(input); }
  /** Orders the cash book by time, works out running balances and refuses an overdrawn account. */
  settleAccounts() {
    const balances = new Map<string, number>(), incoming = (m: Movement) => m.direction === "money_in" || Boolean(m.transferIn);
    for (const m of [...this.movements].sort((a, b) => +a.at - +b.at || Number(incoming(b)) - Number(incoming(a)))) {
      const next = (balances.get(m.accountId) ?? 0) + (incoming(m) ? m.amount : -m.amount);
      if (next < 0) throw new Error(`Demo cash book is overdrawn by ${-next} at "${m.description}" on ${iso(m.at)}`);
      balances.set(m.accountId, next);
      this.rows.add("accountTransaction", { ...this.scope, ...(m.id ? { id: m.id } : {}), accountId: m.accountId, direction: m.direction, amount: m.amount, balanceAfter: next, referenceType: m.referenceType, referenceId: m.referenceId, description: m.description, createdById: m.by, occurredOn: m.occurredOn, incomeSource: m.incomeSource, incomeCategoryId: m.incomeCategoryId, createdAt: m.at });
    }
    for (const account of this.rows.list("account")) account.balance = balances.get(account.id) ?? 0;
  }

  /** The key is predictable, so a rerun after a failure overwrites instead of leaving orphans. */
  attach(fileName: string, purpose: string, userId: string, buffer: Buffer, createdAt: Date) {
    const storageKey = `${this.scope.tenantId}/${this.scope.projectId}/${purpose}/demo-${String(this.files.length + 1).padStart(4, "0")}.png`;
    this.files.push({ storageKey, buffer, contentType: "image/png" });
    return this.rows.add("upload", { ...this.scope, userId, fileName, mimeType: "image/png", size: buffer.length, storageKey, purpose, createdAt }).id;
  }

  log(action: string, entityType: string, entityId: string, actorUserId: string, createdAt: Date, after: unknown = {}) {
    this.rows.add("activity", { ...this.scope, actorUserId, action, entityType, entityId, after: json(after), createdAt });
  }
}
