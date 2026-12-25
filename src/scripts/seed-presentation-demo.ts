/**
 * Trusted operator CLI: create the presentation demo organization with realistic data in every project type.
 * Dry run by default; pass --apply to write. Run on the backend host.
 *
 *   npm run demo:seed -- --owner-email=you@example.com --member-email=you+member@example.com [--only=fund_shares,construction] [--apply]
 *
 * Only ever writes inside its own organization (slug below); no other organization is read or changed.
 * Each project is written in one transaction and marked, so a rerun finishes what is missing and never
 * duplicates or overwrites. Rows are written directly: no email, SMS, push or WhatsApp message is sent.
 */
import { pathToFileURL } from "node:url";
import type { Prisma, ProjectType } from "@prisma/client";
import { z } from "zod";
import { env } from "../config/env.js";
import { prisma } from "../core/prisma/client.js";
import { withDefaultMemberDocumentTitles } from "../core/projects/member-document-titles.js";
import { landDevelopmentEnabled } from "../core/projects/project-types.js";
import { getStorageMode, storeObject } from "../core/storage/object-storage.service.js";
import { saveSubscription } from "../core/subscription/subscription.repository.js";
import { enabled as instituteEnabled } from "../modules/institute/institute.policy.js";
import { accounting, billing, institute, payroll, type DocumentCounter } from "./presentation-demo/business-projects.js";
import { DemoContext, addMonths, date, dhakaToday, json, newId, type People } from "./presentation-demo/core.js";
import { construction, fundShares, landDevelopment, LAND_SHARE_PROJECT } from "./presentation-demo/funded-projects.js";
import { DEMO_MEMBER_NAME, demoMobile } from "./presentation-demo/roster.js";

export const DEMO_TENANT = { name: "Fund Nesta Presentation", slug: "fund-nesta-presentation", documentPrefix: "FNP" };
enum DemoAction { TenantCreated = "presentation_demo.created", ProjectSeeded = "presentation_demo.seeded", ShareProjectCreated = "presentation_demo.share_project" }
type Teacher = { id: string; name: string };
type Team = { people: People; teachers: Teacher[] };
type ProjectData = Omit<Prisma.ProjectUncheckedUpdateInput, "id" | "tenantId">;
type Spec = { type: ProjectType; name: string; address: string; memberPortal: boolean; available: () => boolean; build: (ctx: DemoContext, team: Team, counter: DocumentCounter) => ProjectData };
const always = () => true;

export const PROJECTS: Spec[] = [
  { type: "fund_shares", name: "Shapla Heights Owners' Fund", address: "Bashundhara R/A, Dhaka (demo)", memberPortal: true, available: always, build: ctx => fundShares(ctx) },
  { type: "construction", name: "Sunrise Heights Construction", address: "Bashundhara R/A, Dhaka (demo)", memberPortal: true, available: always, build: ctx => construction(ctx) as ProjectData },
  { type: "land_development", name: "Meghna Green Land", address: "Sonargaon, Narayanganj (demo)", memberPortal: true, available: landDevelopmentEnabled, build: ctx => landDevelopment(ctx) as ProjectData },
  { type: "accounting", name: "Petra Traders", address: "Motijheel, Dhaka (demo)", memberPortal: false, available: always, build: (ctx, _team, counter) => accounting(ctx, counter) },
  { type: "billing", name: "Green View Tower", address: "Mirpur DOHS, Dhaka (demo)", memberPortal: false, available: always, build: ctx => billing(ctx) },
  { type: "payroll_pf", name: "Nesta Services Payroll", address: "Banani, Dhaka (demo)", memberPortal: false, available: always, build: ctx => payroll(ctx) },
  { type: "institute", name: "Bright Future School", address: "Mohammadpur, Dhaka (demo)", memberPortal: false, available: instituteEnabled, build: (ctx, team) => institute(ctx, team.teachers) as ProjectData },
];
const TEACHERS = ["Rowshan Ara", "Delwar Hossain", "Mahmuda Khatun", "Shariful Islam", "Sabina Yasmin"];

const usage = "Usage: npm run demo:seed -- --owner-email=you@example.com --member-email=you+member@example.com [--only=type,type] [--apply]";
export function parseArgs(args: string[]) {
  const option = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3).trim();
  const unknown = args.filter(arg => !/^--(apply|owner-email=.+|member-email=.+|only=.+)$/.test(arg));
  if (unknown.length) throw new Error(`Unknown option: ${unknown.join(" ")}\n${usage}`);
  const email = z.string().email(), owner = email.safeParse(option("owner-email")?.toLowerCase()), member = email.safeParse(option("member-email")?.toLowerCase());
  if (!owner.success || !member.success) throw new Error(`Give two email addresses that can receive a login code.\n${usage}`);
  if (owner.data === member.data) throw new Error("The admin and the demo member need different email addresses. A Gmail address with +member works.");
  const only = option("only")?.split(",").map(v => v.trim()), known = PROJECTS.map(p => p.type as string);
  const wrong = only?.filter(type => !known.includes(type)) ?? [];
  if (wrong.length) throw new Error(`Unknown project type: ${wrong.join(", ")}. Choose from ${known.join(", ")}.`);
  return { apply: args.includes("--apply"), ownerEmail: owner.data, memberEmail: member.data, only };
}
type Options = ReturnType<typeof parseArgs>;

/** The demo organization, or null. Refuses an organization that this command did not create. */
async function findDemoTenant() {
  const tenant = await prisma.tenant.findUnique({ where: { slug: DEMO_TENANT.slug }, include: { projects: { where: { isActive: true } } } });
  if (!tenant) return null;
  const marker = await prisma.activity.findFirst({ where: { tenantId: tenant.id, action: DemoAction.TenantCreated } });
  if (!marker || tenant.deletionStartedAt) throw new Error(`An organization with the slug "${DEMO_TENANT.slug}" exists but is not a usable demo organization. Nothing was changed.`);
  const team = marker.after as unknown as Team & { ownerEmail: string; memberEmail: string };
  const seeded = new Set((await prisma.activity.findMany({ where: { tenantId: tenant.id, action: DemoAction.ProjectSeeded }, select: { projectId: true } })).map(row => row.projectId));
  // The land project's share project is a second fund project; it is never the Fund / Shares demo itself.
  const shareProjects = new Set((await prisma.activity.findMany({ where: { tenantId: tenant.id, action: DemoAction.ShareProjectCreated }, select: { projectId: true } })).map(row => row.projectId));
  return { id: tenant.id, team, projects: tenant.projects.filter(p => !shareProjects.has(p.id)).map(p => ({ id: p.id, type: p.projectType, seeded: seeded.has(p.id) })) };
}

async function createTenant(options: Options, now: Date) {
  await prisma.$transaction(async tx => {
    const tenantId = newId();
    /** Demo numbers belong to this command, so staff left over from a deleted demo organization are reused. */
    const account = async (name: string, mobile: string, email?: string) => {
      const byMobile = await tx.user.findUnique({ where: { mobile } });
      const existing = email ? await tx.user.findUnique({ where: { email } }) : byMobile;
      if (existing && !existing.isActive) throw new Error(`The login ${email ?? mobile} is switched off`);
      const identity = existing ?? await tx.user.create({ data: { name, email, mobile: byMobile ? undefined : mobile } });
      return (await tx.tenantUser.create({ data: { tenantId, userId: identity.id } })).id;
    };
    await tx.tenant.create({ data: { id: tenantId, ...DEMO_TENANT, currency: "BDT" } });
    const people: People = {
      owner: await account("Raihan Chowdhury", demoMobile(10), options.ownerEmail), accountant: await account("Farhana Akter", demoMobile(11)),
      approver: await account("Engr. Kabir Hossain", demoMobile(12)), demoMember: await account(DEMO_MEMBER_NAME, demoMobile(101), options.memberEmail),
    };
    const teachers: Teacher[] = [];
    for (const [i, name] of TEACHERS.entries()) teachers.push({ id: await account(name, demoMobile(21 + i)), name });
    await tx.tenant.update({ where: { id: tenantId }, data: { contact: { ...withDefaultMemberDocumentTitles({}, "fund_shares"), owner_user_id: people.owner } } });
    // Complimentary access with no project limit; no payment or revenue is recorded.
    await saveSubscription(tx, tenantId, { package: "custom", status: "trial", billing_cycle: "yearly", trial_starts_at: now.toISOString(), trial_ends_at: date(addMonths(dhakaToday(now), 24)).toISOString(), current_period_start_at: null, current_period_end_at: null, quota_reset_at: null, renewal_term_years: 1, updated_at: now.toISOString() }, { event: "demo_access_granted" });
    await tx.activity.create({ data: { tenantId, actorUserId: people.owner, action: DemoAction.TenantCreated, entityType: "tenant", entityId: tenantId, after: json({ people, teachers, ownerEmail: options.ownerEmail, memberEmail: options.memberEmail }) } });
  }, { isolationLevel: "Serializable", timeout: 30_000 });
}

async function ensureProject(tenantId: string, spec: Spec, team: Team) {
  return prisma.$transaction(async tx => {
    const existing = await tx.project.findFirst({ where: { tenantId, projectType: spec.type, isActive: true } });
    if (existing) return existing.id;
    const project = await tx.project.create({ data: { tenantId, name: spec.name, projectType: spec.type, totalShares: 1, address: spec.address } }), scope = { tenantId, projectId: project.id };
    for (const [role, userId] of [["owner", team.people.owner], ["accountant", team.people.accountant], ["approver", team.people.approver]] as const) await tx.projectMembership.create({ data: { ...scope, role, userId } });
    if (!await tx.onboardingProgress.findUnique({ where: { tenantId } })) await tx.onboardingProgress.create({ data: { ...scope, status: "completed", accountantStepStatus: "done", accountsStepStatus: "done", shareholdersStepStatus: "done", accountantUserId: team.people.accountant, completedAt: new Date() } });
    return project.id;
  }, { timeout: 30_000 });
}

/**
 * The fund project the land project's share buyers join (created once; a rerun finds it again).
 * It starts with the team and a cash account; its members come from the land project's sales.
 */
async function ensureLandShareProject(tenantId: string, team: Team) {
  const marker = await prisma.activity.findFirst({ where: { tenantId, action: DemoAction.ShareProjectCreated }, orderBy: { createdAt: "desc" }, select: { projectId: true } });
  const existing = marker?.projectId ? await prisma.project.findFirst({ where: { id: marker.projectId, tenantId, isActive: true }, select: { id: true } }) : null;
  if (existing) return existing.id;
  return prisma.$transaction(async tx => {
    const project = await tx.project.create({ data: { tenantId, name: LAND_SHARE_PROJECT.name, projectType: "fund_shares", totalShares: LAND_SHARE_PROJECT.totalShares, address: LAND_SHARE_PROJECT.address } });
    for (const [role, userId] of [["owner", team.people.owner], ["accountant", team.people.accountant], ["approver", team.people.approver]] as const) await tx.projectMembership.create({ data: { tenantId, projectId: project.id, role, userId } });
    await tx.account.create({ data: { tenantId, projectId: project.id, name: "Cash", type: "cash", isDefault: true } });
    await tx.activity.create({ data: { tenantId, projectId: project.id, actorUserId: team.people.owner, action: DemoAction.ShareProjectCreated, entityType: "project", entityId: project.id, after: { from_land_project: "Meghna Green Land" } } });
    return project.id;
  }, { timeout: 30_000 });
}

export function buildProject(spec: Spec, tenantId: string, projectId: string, team: Team, now: Date, links: DemoContext["links"] = {}) {
  const ctx = new DemoContext(tenantId, projectId, team.people, dhakaToday(now), now), counter: DocumentCounter = { prefix: DEMO_TENANT.documentPrefix, next: new Map() };
  ctx.links = links;
  const project = spec.build(ctx, team, counter);
  ctx.settleAccounts();
  return { ctx, project, counter };
}

async function seedProject(spec: Spec, tenantId: string, projectId: string, team: Team, now: Date) {
  const links = spec.type === "land_development" ? { shareProjectId: await ensureLandShareProject(tenantId, team) } : {};
  const { ctx, project, counter } = buildProject(spec, tenantId, projectId, team, now, links), scope = { tenantId, projectId };
  // Files first: a record must never point at an image that failed to upload.
  const queue = [...ctx.files];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let file = queue.pop(); file; file = queue.pop()) await storeObject(file); }));
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`presentation-demo:${projectId}`}, 0))::text`;
    if (await tx.activity.findFirst({ where: { ...scope, action: DemoAction.ProjectSeeded } })) return;
    if (await tx.account.count({ where: scope }) || await tx.member.count({ where: scope }) || await tx.customer.count({ where: scope })) throw new Error(`${spec.name} already has records but no demo marker. Refusing to mix data.`);
    await tx.project.update({ where: { id: projectId }, data: project });
    await ctx.rows.write(tx);
    for (const [key, lastValue] of counter.next) { const [kind, period] = key.split("|") as [string, string]; await tx.documentNumberSequence.create({ data: { tenantId, kind, period, lastValue } }); }
    await tx.activity.create({ data: { ...scope, actorUserId: team.people.owner, action: DemoAction.ProjectSeeded, entityType: "project", entityId: projectId, after: { version: 1, as_of: ctx.today, files: ctx.files.length } } });
  }, { timeout: 120_000, maxWait: 15_000 });
  return summary(ctx);
}

function summary(ctx: DemoContext) {
  const counts = ctx.rows.counts(), balance = ctx.rows.list("account").reduce((n, a) => n + a.balance!, 0);
  const labels: Array<[string, string]> = [["member", "members"], ["schedule", "installments"], ["deposit", "deposits"], ["expense", "expenses"], ["customer", "customers"], ["businessDocument", "sales documents"], ["billingInvoice", "invoices"], ["payrollEmployee", "employees"], ["instituteStudent", "students"]];
  return `${labels.filter(([k]) => counts[k]).map(([k, label]) => `${counts[k]} ${label}`).join(", ")}, ${ctx.files.length} attachments, balance BDT ${balance.toLocaleString("en-IN")}`;
}

export async function run(options: Options, log: (line: string) => void = console.log) {
  const now = new Date(), chosen = PROJECTS.filter(p => !options.only || options.only.includes(p.type));
  const { host, pathname } = new URL(process.env.DATABASE_URL ?? "postgresql://not-set/");
  log(`Database ${host}${pathname} · files ${getStorageMode()}${env.nodeEnv ? ` · ${env.nodeEnv}` : ""} · data as of ${dhakaToday(now)}`);
  let tenant = await findDemoTenant();
  if (tenant && (tenant.team.ownerEmail !== options.ownerEmail || tenant.team.memberEmail !== options.memberEmail)) throw new Error("The demo organization already exists with other login emails. Use the same emails to finish it.");
  if (!tenant && options.apply) { await createTenant(options, now); tenant = await findDemoTenant(); }
  log(tenant ? `Organization "${DEMO_TENANT.name}" (${DEMO_TENANT.slug})` : `Will create organization "${DEMO_TENANT.name}" (${DEMO_TENANT.slug})`);
  const team: Team = tenant?.team ?? { people: { owner: "owner", accountant: "accountant", approver: "approver", demoMember: "member" }, teachers: TEACHERS.map((name, i) => ({ id: `teacher${i}`, name })) };
  for (const spec of chosen) {
    const existing = tenant?.projects.find(p => p.type === spec.type);
    if (existing?.seeded) { log(`  ${spec.name} [${spec.type}] already filled, left as it is`); continue; }
    if (!spec.available()) { log(`  ${spec.name} [${spec.type}] skipped: this type is switched off on this server`); continue; }
    if (options.apply && tenant) log(`  ${spec.name} [${spec.type}] created: ${await seedProject(spec, tenant.id, await ensureProject(tenant.id, spec, team), team, now)}`);
    else log(`  ${spec.name} [${spec.type}] would get: ${summary(buildProject(spec, "preview", "preview-project", team, now, spec.type === "land_development" ? { shareProjectId: "preview-share-project" } : {}).ctx)}`);
  }
  log(options.apply ? `Done. Sign in with an email code: admin ${options.ownerEmail}, member ${options.memberEmail}` : "Preview only, nothing was written. Add --apply to create it.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve().then(() => run(parseArgs(process.argv.slice(2))))
    .catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
