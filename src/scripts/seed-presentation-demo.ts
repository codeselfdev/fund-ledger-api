/**
 * Trusted operator CLI: create the presentation demo organization with realistic data in every project type.
 * Dry run by default; pass --apply to write. Run on the backend host.
 *
 *   npm run demo:seed -- --owner-email=you@example.com --member-email=you+member@example.com [--investor-email=you+investor@example.com] [--only=fund_shares,construction] [--reset] [--apply]
 *
 * --investor-email adds a login for one land investor (Farzana Haque) that opens only the land project.
 * It can be added later to an organization that already exists.
 *
 * --reset, with --only, empties the chosen demo projects (records and stored files) and fills them again with the
 * current demo data. For the land project its shareholders' project goes too. Only projects this command filled are
 * touched; a project someone added to the demo organization by hand is left alone.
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
import { deleteProjectRows } from "../modules/projects/project-deletion.service.js";
import { landDevelopmentEnabled } from "../core/projects/project-types.js";
import { getStorageMode, projectObjectKeys, purgeObject, storeObject } from "../core/storage/object-storage.service.js";
import { saveSubscription } from "../core/subscription/subscription.repository.js";
import { enabled as instituteEnabled } from "../modules/institute/institute.policy.js";
import { accounting, billing, institute, payroll, type DocumentCounter } from "./presentation-demo/business-projects.js";
import { DemoContext, addMonths, date, dhakaToday, json, newId, type People } from "./presentation-demo/core.js";
import { construction, fundShares, landDevelopment, LAND_DEMO_INVESTOR_LOGIN, LAND_SHARE_PROJECT } from "./presentation-demo/funded-projects.js";
import { DEMO_MEMBER_NAME, demoMobile, ROSTER } from "./presentation-demo/roster.js";

export const DEMO_TENANT = { name: "Fund Nesta Presentation", slug: "fund-nesta-presentation", documentPrefix: "FNP" };
enum DemoAction { TenantCreated = "presentation_demo.created", ProjectSeeded = "presentation_demo.seeded", ShareProjectCreated = "presentation_demo.share_project", InvestorLoginCreated = "presentation_demo.investor_login" }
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

const usage = "Usage: npm run demo:seed -- --owner-email=you@example.com --member-email=you+member@example.com [--investor-email=you+investor@example.com] [--only=type,type] [--reset] [--apply]";
export function parseArgs(args: string[]) {
  const option = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3).trim();
  const unknown = args.filter(arg => !/^--(apply|reset|owner-email=.+|member-email=.+|investor-email=.+|only=.+)$/.test(arg));
  if (unknown.length) throw new Error(`Unknown option: ${unknown.join(" ")}\n${usage}`);
  const email = z.string().email(), owner = email.safeParse(option("owner-email")?.toLowerCase()), member = email.safeParse(option("member-email")?.toLowerCase());
  if (!owner.success || !member.success) throw new Error(`Give two email addresses that can receive a login code.\n${usage}`);
  if (owner.data === member.data) throw new Error("The admin and the demo member need different email addresses. A Gmail address with +member works.");
  const investorOption = option("investor-email"), investor = investorOption === undefined ? undefined : email.safeParse(investorOption.toLowerCase());
  if (investor && !investor.success) throw new Error(`The investor email is not a valid address.\n${usage}`);
  if (investor?.data && [owner.data, member.data].includes(investor.data)) throw new Error("The demo investor needs an email address of its own. A Gmail address with +investor works.");
  const only = option("only")?.split(",").map(v => v.trim()), known = PROJECTS.map(p => p.type as string);
  const wrong = only?.filter(type => !known.includes(type)) ?? [];
  if (wrong.length) throw new Error(`Unknown project type: ${wrong.join(", ")}. Choose from ${known.join(", ")}.`);
  const reset = args.includes("--reset");
  if (reset && !only?.length) throw new Error(`--reset empties projects, so name them with --only, for example --only=land_development.\n${usage}`);
  return { apply: args.includes("--apply"), reset, ownerEmail: owner.data, memberEmail: member.data, investorEmail: investor?.data, only };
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
  // The investor login is added on its own, so it can come to an organization created before it existed.
  const investorMarker = await prisma.activity.findFirst({ where: { tenantId: tenant.id, action: DemoAction.InvestorLoginCreated }, orderBy: { createdAt: "asc" } });
  const investor = investorMarker?.after as unknown as InvestorLogin | undefined;
  if (investor) team.people = { ...team.people, demoInvestor: investor.userId };
  return { id: tenant.id, team, investorEmail: investor?.email, projects: tenant.projects.filter(p => !shareProjects.has(p.id)).map(p => ({ id: p.id, type: p.projectType, seeded: seeded.has(p.id) })) };
}

type InvestorLogin = { userId: string; email: string };

/** Demo numbers belong to this command, so logins left over from a deleted demo organization are reused. */
async function demoAccount(tx: Prisma.TransactionClient, tenantId: string, name: string, mobile: string, email?: string) {
  const byMobile = await tx.user.findUnique({ where: { mobile } });
  const existing = email ? await tx.user.findUnique({ where: { email } }) : byMobile;
  if (existing && !existing.isActive) throw new Error(`The login ${email ?? mobile} is switched off`);
  const identity = existing ?? await tx.user.create({ data: { name, email, mobile: byMobile ? undefined : mobile } });
  return (await tx.tenantUser.upsert({ where: { tenantId_userId: { tenantId, userId: identity.id } }, create: { tenantId, userId: identity.id }, update: {} })).id;
}

async function createTenant(options: Options, now: Date) {
  await prisma.$transaction(async tx => {
    const tenantId = newId();
    const account = (name: string, mobile: string, email?: string) => demoAccount(tx, tenantId, name, mobile, email);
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

/** After a reset only a project of the demo's own name is reused, so a project added by hand is never filled. */
async function ensureProject(tenantId: string, spec: Spec, team: Team, afterReset = false) {
  return prisma.$transaction(async tx => {
    const existing = await tx.project.findFirst({ where: { tenantId, projectType: spec.type, isActive: true, ...(afterReset ? { name: spec.name } : {}) } });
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

/** Adds the investor login once: an account for the land investor at LAND_DEMO_INVESTOR_LOGIN, with the given email. */
async function createInvestorLogin(tenantId: string, email: string, team: Team) {
  const investor = ROSTER[LAND_DEMO_INVESTOR_LOGIN]!;
  await prisma.$transaction(async tx => {
    if (await tx.activity.findFirst({ where: { tenantId, action: DemoAction.InvestorLoginCreated } })) return;
    const userId = await demoAccount(tx, tenantId, investor.name, investor.mobile, email);
    const login: InvestorLogin = { userId, email };
    await tx.activity.create({ data: { tenantId, actorUserId: team.people.owner, action: DemoAction.InvestorLoginCreated, entityType: "tenant_user", entityId: userId, after: json(login) } });
  }, { isolationLevel: "Serializable", timeout: 30_000 });
}

/**
 * Links the investor login to its investor in the land project and lets it into that project only, as a member
 * (every land member is an investor). Safe to run again; refuses an investor record that has another login.
 */
async function linkInvestorLogin(tenantId: string, projectId: string, userId: string) {
  const investor = ROSTER[LAND_DEMO_INVESTOR_LOGIN]!;
  return prisma.$transaction(async tx => {
    const member = await tx.member.findFirst({ where: { tenantId, projectId, mid: investor.mid } });
    if (!member) return `investor login not linked: ${investor.name} is not in the land project`;
    if (member.userId && member.userId !== userId) throw new Error(`${investor.name} in the land project already has another login. Nothing was changed.`);
    if (!member.userId) await tx.member.update({ where: { id: member.id }, data: { userId } });
    const membership = await tx.projectMembership.findUnique({ where: { projectId_userId_role: { projectId, userId, role: "member" } } });
    if (!membership) await tx.projectMembership.create({ data: { tenantId, projectId, userId, role: "member", memberId: member.id } });
    else if (membership.memberId !== member.id) await tx.projectMembership.update({ where: { id: membership.id }, data: { memberId: member.id } });
    return `investor login is ${investor.name} (${investor.mid}) in the land project`;
  }, { timeout: 30_000 });
}

/**
 * The projects this command filled for one type, oldest first; for the land project its shareholders' project
 * follows it (the land project's sales point at the share project's members, so the land project goes first).
 * A project still locked by an earlier reset that stopped part way is included, so a rerun finishes it.
 */
async function resetTargets(tenantId: string, type: ProjectType) {
  const marked = async (action: DemoAction) => (await prisma.activity.findMany({ where: { tenantId, action }, select: { projectId: true } })).flatMap(row => row.projectId ? [row.projectId] : []);
  const find = (ids: string[], where: Prisma.ProjectWhereInput = {}) => prisma.project.findMany({ where: { tenantId, id: { in: ids }, ...where }, select: { id: true, name: true }, orderBy: { createdAt: "asc" } });
  const projects = await find(await marked(DemoAction.ProjectSeeded), { projectType: type });
  return type === "land_development" ? [...projects, ...await find(await marked(DemoAction.ShareProjectCreated))] : projects;
}

/** Empties one demo project the way project deletion does: lock it, remove its stored files, then its records and the project. */
async function resetProject(tenantId: string, projectId: string) {
  await prisma.$transaction(async tx => {
    // Waits for file uploads in flight; afterwards no upload or change can reach the project.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${projectId}, 0))::text`;
    const other = await tx.project.findFirst({ where: { tenantId, id: { not: projectId }, isActive: true, deletionStartedAt: null }, orderBy: { createdAt: "asc" } });
    if (other) await tx.onboardingProgress.updateMany({ where: { tenantId, projectId }, data: { projectId: other.id } });
    await tx.project.update({ where: { id: projectId }, data: { isActive: false, deletionStartedAt: new Date() } });
  }, { timeout: 30_000 });
  const removed = new Set<string>();
  for (let keys = await projectObjectKeys(tenantId, projectId, 100); keys.length; keys = await projectObjectKeys(tenantId, projectId, 100)) {
    if (keys.every(key => removed.has(key))) throw new Error("Stored files did not go away; the project stays locked. Run the reset again.");
    for (let i = 0; i < keys.length; i += 5) await Promise.all(keys.slice(i, i + 5).map(key => purgeObject(key)));
    for (const key of keys) removed.add(key);
  }
  await prisma.$transaction(tx => deleteProjectRows(tx, tenantId, projectId), { timeout: 120_000, maxWait: 15_000 });
  return removed.size;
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
  if (tenant?.investorEmail && options.investorEmail && tenant.investorEmail !== options.investorEmail) throw new Error(`The demo investor already signs in as ${tenant.investorEmail}. Use that --investor-email, or leave it out.`);
  if (!tenant && options.apply) { await createTenant(options, now); tenant = await findDemoTenant(); }
  if (tenant && options.apply && options.investorEmail && !tenant.investorEmail) { await createInvestorLogin(tenant.id, options.investorEmail, tenant.team); tenant = await findDemoTenant(); }
  log(tenant ? `Organization "${DEMO_TENANT.name}" (${DEMO_TENANT.slug})` : `Will create organization "${DEMO_TENANT.name}" (${DEMO_TENANT.slug})`);
  if (options.reset && tenant) {
    for (const spec of chosen) {
      const targets = await resetTargets(tenant.id, spec.type);
      if (!targets.length) { log(`  ${spec.name} [${spec.type}] has no demo data to reset`); continue; }
      const names = targets.map(t => t.name).join(" and ");
      if (!options.apply) { log(`  Will reset ${names}: its records and files are removed, then it is filled again`); continue; }
      for (const target of targets) log(`  ${target.name} emptied: ${await resetProject(tenant.id, target.id)} stored files removed`);
    }
    if (options.apply) tenant = await findDemoTenant();
  }
  const team: Team = tenant?.team ?? { people: { owner: "owner", accountant: "accountant", approver: "approver", demoMember: "member", ...(options.investorEmail ? { demoInvestor: "investor" } : {}) }, teachers: TEACHERS.map((name, i) => ({ id: `teacher${i}`, name })) };
  if (!options.apply && options.investorEmail && !tenant?.investorEmail) log(`Will add the investor login ${options.investorEmail} (${ROSTER[LAND_DEMO_INVESTOR_LOGIN]!.name}, land project only)`);
  for (const spec of chosen) {
    const existing = tenant?.projects.find(p => p.type === spec.type);
    // A dry run with --reset previews the fresh data, since the reset would empty the project first.
    if (existing?.seeded && !(options.reset && !options.apply)) { log(`  ${spec.name} [${spec.type}] already filled, left as it is`); continue; }
    if (!spec.available()) { log(`  ${spec.name} [${spec.type}] skipped: this type is switched off on this server`); continue; }
    if (options.apply && tenant) log(`  ${spec.name} [${spec.type}] ${options.reset ? "filled again" : "created"}: ${await seedProject(spec, tenant.id, await ensureProject(tenant.id, spec, team, options.reset), team, now)}`);
    else log(`  ${spec.name} [${spec.type}] would get: ${summary(buildProject(spec, "preview", "preview-project", team, now, spec.type === "land_development" ? { shareProjectId: "preview-share-project" } : {}).ctx)}`);
  }
  // Linked after the land project exists, whether it was filled now or earlier.
  const investorEmail = tenant?.investorEmail;
  if (options.apply && tenant && team.people.demoInvestor) {
    // The land project this command filled, never one added by hand.
    const filled = (await prisma.activity.findMany({ where: { tenantId: tenant.id, action: DemoAction.ProjectSeeded }, select: { projectId: true } })).flatMap(row => row.projectId ? [row.projectId] : []);
    const land = await prisma.project.findFirst({ where: { tenantId: tenant.id, projectType: "land_development", isActive: true, id: { in: filled } }, select: { id: true } });
    log(land ? `  ${await linkInvestorLogin(tenant.id, land.id, team.people.demoInvestor)}` : "  investor login waits for the land project: add --only=land_development");
  }
  log(options.apply ? `Done. Sign in with an email code: admin ${options.ownerEmail}, member ${options.memberEmail}${investorEmail ? `, investor ${investorEmail}` : ""}` : "Preview only, nothing was written. Add --apply to create it.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve().then(() => run(parseArgs(process.argv.slice(2))))
    .catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
