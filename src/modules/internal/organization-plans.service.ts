import { Prisma, type TenantSubscription } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../core/prisma/client.js";
import { badRequest, conflict, notFound } from "../../core/http/api-error.js";
import { saveSubscription, subscriptionContext, subscriptionData, type SubscriptionData } from "../../core/subscription/subscription.repository.js";
import { evaluateSubscription } from "../../core/subscription/subscription.service.js";
import { PACKAGES, packageId, type PackageId } from "../../core/subscription/packages.js";
import { tenantQuota } from "../../core/subscription/quota.service.js";
import { listInvoices } from "../subscription/billing.service.js";

/**
 * Platform administration of an organization's plan: list organizations with their plan, read one, and set its
 * package, state and access date directly (for complimentary, custom or offline deals). Every change is saved
 * through the subscription history and the internal audit log, with the operator's reason.
 */
export enum PlanState { Trial = "trial", Active = "active", Expired = "expired" }
export enum PlanEvent { Changed = "master_admin.plan_changed" }
const PAGE = 30;
/** Access dates are calendar days in Bangladesh; access runs to the end of that day. */
const DHAKA_OFFSET = "+06:00";
const MAX_YEARS_AHEAD = 10;

export const planChangeSchema = z.object({
  package: z.enum(["free", "starter", "business", "custom"]),
  status: z.nativeEnum(PlanState),
  billing_cycle: z.enum(["monthly", "yearly"]),
  access_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reason: z.string().trim().min(5, "Write why the plan is changing (at least 5 characters).").max(500),
  expected_revision: z.number().int().min(0),
  allow_over_quota: z.boolean().default(false),
}).strict();
export type PlanChange = z.infer<typeof planChangeSchema>;

const dhakaToday = (now: Date) => new Date(now.getTime() + 6 * 3_600_000).toISOString().slice(0, 10);
/** The last moment of a Bangladesh calendar day, as an instant. */
export function endOfDhakaDay(day: string) {
  const end = new Date(`${day}T23:59:59.999${DHAKA_OFFSET}`);
  // 23:59 in Dhaka is 17:59 UTC the same day, so a day that does not exist (31 April) shows up as a different date.
  if (Number.isNaN(end.getTime()) || end.toISOString().slice(0, 10) !== day) throw badRequest("Choose a real calendar date.");
  return end;
}

type OverQuota = { users: boolean; documents: boolean; projects: boolean };
function overQuota(usage: { users: number; documents: number; projects: number }, plan: PackageId): OverQuota {
  const limits = PACKAGES[plan] as { users: number | null; documents: number | null; projects: number | null };
  return { users: limits.users !== null && usage.users > limits.users, documents: limits.documents !== null && usage.documents > limits.documents, projects: limits.projects !== null && usage.projects > limits.projects };
}

/** The subscription a change produces, from the stored one. Pure, so the rules can be tested on their own. */
export function nextSubscription(current: SubscriptionData | null, change: Pick<PlanChange, "package" | "status" | "billing_cycle" | "access_until">, now = new Date()): SubscriptionData {
  if (change.package === "free" && change.status === PlanState.Active) throw badRequest("The Free Trial package can only be a trial. Choose Starter, Business or Custom for a paid plan.");
  const iso = now.toISOString();
  const base: SubscriptionData = current ?? { status: "trial", package: "free", billing_cycle: "yearly", trial_starts_at: iso, trial_ends_at: iso,
    current_period_start_at: null, current_period_end_at: null, quota_reset_at: null, renewal_term_years: 1, updated_at: iso };
  if (change.status === PlanState.Expired) return { ...base, package: change.package, billing_cycle: change.billing_cycle, status: "expired", updated_at: iso };
  if (!change.access_until) throw badRequest("Choose the date access runs until.");
  if (change.access_until < dhakaToday(now)) throw badRequest("The access date has already passed. Choose today or a later date, or set the plan to expired.");
  const limit = new Date(now); limit.setUTCFullYear(limit.getUTCFullYear() + MAX_YEARS_AHEAD);
  const end = endOfDhakaDay(change.access_until);
  if (end > limit) throw badRequest(`Choose a date within ${MAX_YEARS_AHEAD} years.`);
  if (change.status === PlanState.Trial) {
    // A trial runs on the trial dates; a stored paid period would take precedence, so it is cleared.
    return { ...base, status: "trial", package: change.package, billing_cycle: change.billing_cycle, trial_starts_at: base.trial_starts_at ?? iso,
      trial_ends_at: end.toISOString(), current_period_start_at: null, current_period_end_at: null, updated_at: iso };
  }
  const start = base.current_period_start_at && new Date(base.current_period_start_at) < end ? base.current_period_start_at : iso;
  return { ...base, status: "active", package: change.package, billing_cycle: change.billing_cycle, current_period_start_at: start, current_period_end_at: end.toISOString(), updated_at: iso };
}

function summary(tenant: { contact: unknown; subscription: TenantSubscription | null }, now = new Date()) {
  const context = subscriptionContext(tenant), access = evaluateSubscription(context, now);
  return { package: packageId(context), state: access.status, has_access: access.has_access, access_phase: access.access_phase, in_grace_period: access.in_grace_period,
    access_ends_at: access.billing_period_end_at, grace_ends_at: access.grace_ends_at, days_left: access.days_left, billing_cycle: access.billing_cycle };
}

async function owners(tenants: { id: string; contact: unknown }[]) {
  const ownerId = (contact: unknown) => contact && typeof contact === "object" && !Array.isArray(contact) && typeof (contact as Record<string, unknown>).owner_user_id === "string" ? (contact as Record<string, string>).owner_user_id : null;
  const ids = tenants.flatMap(t => ownerId(t.contact) ?? []);
  const rows = ids.length ? await prisma.tenantUser.findMany({ where: { id: { in: ids } }, select: { id: true, identity: { select: { name: true, email: true, mobile: true } } } }) : [];
  return new Map(tenants.map(t => [t.id, rows.find(row => row.id === ownerId(t.contact))?.identity ?? null]));
}

export async function listOrganizationPlans(offset = 0, search?: string) {
  const term = search?.trim();
  const contains = term ? { contains: term, mode: Prisma.QueryMode.insensitive } : undefined;
  const tenants = await prisma.tenant.findMany({
    where: { deletionStartedAt: null, ...(contains ? { OR: [{ name: contains }, { slug: contains }, { id: term }, { users: { some: { identity: { OR: [{ email: contains }, { mobile: contains }] } } } }] } : {}) },
    select: { id: true, name: true, slug: true, createdAt: true, contact: true, subscription: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: offset, take: PAGE + 1,
  });
  const page = tenants.slice(0, PAGE), people = await owners(page);
  return {
    organizations: page.map(t => ({ id: t.id, name: t.name, slug: t.slug, created_at: t.createdAt.toISOString(), owner: people.get(t.id) ?? null, plan: summary(t) })),
    next_offset: tenants.length > PAGE ? offset + PAGE : null,
  };
}

export async function organizationPlan(tenantId: string) {
  const tenant = await prisma.tenant.findFirst({ where: { id: tenantId, deletionStartedAt: null }, select: { id: true, name: true, slug: true, createdAt: true, contact: true, subscription: true } });
  if (!tenant) throw notFound("Organization not found.");
  const [quota, invoices, history, people] = await Promise.all([
    tenantQuota(tenant.id), listInvoices(tenant.id),
    prisma.subscriptionHistory.findMany({ where: { tenantId: tenant.id }, orderBy: { revision: "desc" }, take: 10 }),
    owners([tenant]),
  ]);
  return {
    organization: { id: tenant.id, name: tenant.name, slug: tenant.slug, created_at: tenant.createdAt.toISOString(), owner: people.get(tenant.id) ?? null },
    subscription: subscriptionData(tenant.subscription), revision: tenant.subscription?.revision ?? 0, plan: summary(tenant),
    usage: { users: quota.users.used, documents: quota.documents.used, projects: quota.projects.used },
    pending_invoices: invoices.filter(invoice => invoice.status === "open" || invoice.status === "submitted").length,
    history: history.map(row => {
      const current = row.current as Partial<SubscriptionData>;
      return { revision: row.revision, event: row.event, actor: row.actor ?? (row.actorUserId ? "user" : null), created_at: row.createdAt.toISOString(),
        package: current.package ?? null, status: current.status ?? null, access_ends_at: current.current_period_end_at ?? current.trial_ends_at ?? null };
    }),
  };
}

export async function setOrganizationPlan(tenantId: string, change: PlanChange, actor: string, now = new Date()) {
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { deletionStartedAt: true, subscription: true } });
    if (!tenant || tenant.deletionStartedAt) throw notFound("Organization not found.");
    if ((tenant.subscription?.revision ?? 0) !== change.expected_revision) throw conflict("This plan changed since you opened it. Reload the organization and review it again.");
    const previous = subscriptionData(tenant.subscription);
    const next = nextSubscription(previous, change, now);
    const quota = await tenantQuota(tenantId, tx);
    const over = overQuota({ users: quota.users.used, documents: quota.documents.used, projects: quota.projects.used }, change.package);
    if ((over.users || over.documents || over.projects) && !change.allow_over_quota)
      throw conflict(`The organization uses more than ${PACKAGES[change.package].name} allows (${[over.users && "users", over.documents && "documents", over.projects && "businesses"].filter(Boolean).join(", ")}). Confirm to apply it anyway.`);
    await saveSubscription(tx, tenantId, next, { event: PlanEvent.Changed, actor });
    await tx.internalAudit.create({ data: { actor, tenantId, action: PlanEvent.Changed, metadata: {
      reason: change.reason, allow_over_quota: change.allow_over_quota, over_quota: over, previous, current: next,
    } as unknown as Prisma.InputJsonValue } });
  }, { timeout: 30_000 });
  return organizationPlan(tenantId);
}
