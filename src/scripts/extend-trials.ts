/**
 * Trusted operator CLI: extend free trials for existing organizations in bulk.
 * Dry run by default; pass --apply to write. Run on the backend host.
 *
 *   npm run trials:extend -- [--months=3] [--include-revoked] [--campaign=NAME] [--apply]
 *
 * Running trials move from their current end date; lapsed trials restart from now.
 * Paid organizations and organizations whose cleanup has started are never touched.
 * Each organization is extended at most once per campaign, so a rerun after a failure is safe.
 */
import { prisma } from "../core/prisma/client.js";
import { saveSubscription, subscriptionData, type SubscriptionData } from "../core/subscription/subscription.repository.js";
import { addCalendarMonths } from "../core/subscription/packages.js";
import {
  TRIAL_EXTENSION_AUDIT_ACTION, TRIAL_EXTENSION_EVENT, TrialExtensionCategory,
  extendTrial, isTrialExtensionEligible, trialExtensionCategory,
} from "../core/subscription/trial-extension.js";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => args.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const unknown = args.filter(arg => !/^--(apply|include-revoked|months=.+|campaign=.+)$/.test(arg));

const now = new Date();
const months = Number(option("months") ?? 3);
const apply = flag("apply");
const includeRevoked = flag("include-revoked");
const campaign = option("campaign") ?? `trial-extension-${months}m-${now.toISOString().slice(0, 7)}`;
const actor = `operator:extend-trials:${campaign}`;

type Planned = { tenantId: string; name: string; category: TrialExtensionCategory; before: SubscriptionData; after: SubscriptionData | null; alreadyDone: boolean };

const day = (iso: string | null) => iso ? iso.slice(0, 10) : "none";
/** Free-plan documents are purged three calendar months after the trial ends (document-retention.ts). */
const documentsMayBePurged = (row: SubscriptionData) =>
  row.package === "free" && !!row.trial_ends_at && addCalendarMonths(new Date(row.trial_ends_at), 3) <= now;

async function plan(): Promise<{ planned: Planned[]; unmanaged: number }> {
  const planned: Planned[] = [];
  let unmanaged = 0, cursor: string | undefined;
  do {
    const tenants = await prisma.tenant.findMany({
      where: { deletionStartedAt: null }, select: { id: true, name: true, subscription: true },
      orderBy: { id: "asc" }, take: 200, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (!tenants.length) break;
    const done = new Set((await prisma.subscriptionHistory.findMany({
      where: { tenantId: { in: tenants.map(t => t.id) }, event: TRIAL_EXTENSION_EVENT, actor }, select: { tenantId: true },
    })).map(row => row.tenantId));
    for (const tenant of tenants) {
      const before = subscriptionData(tenant.subscription);
      if (!before) { unmanaged++; continue; }
      const category = trialExtensionCategory(before, now);
      planned.push({ tenantId: tenant.id, name: tenant.name, category, before, alreadyDone: done.has(tenant.id),
        after: extendTrial(before, { months, includeRevoked, now }) });
    }
    cursor = tenants[tenants.length - 1]!.id;
  } while (cursor);
  return { planned, unmanaged };
}

async function extendOne(tenantId: string) {
  return prisma.$transaction(async tx => {
    // Lock first, then re-read: a payment approved since planning must win.
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`;
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { deletionStartedAt: true, subscription: true } });
    const before = subscriptionData(tenant?.subscription);
    if (!tenant || tenant.deletionStartedAt || !before) return "skipped" as const;
    if (await tx.subscriptionHistory.findFirst({ where: { tenantId, event: TRIAL_EXTENSION_EVENT, actor }, select: { id: true } })) return "skipped" as const;
    const after = extendTrial(before, { months, includeRevoked, now: new Date() });
    if (!after) return "skipped" as const;
    await saveSubscription(tx, tenantId, after, { event: TRIAL_EXTENSION_EVENT, actor });
    await tx.internalAudit.create({ data: { tenantId, actor, action: TRIAL_EXTENSION_AUDIT_ACTION, metadata: {
      campaign, months, previous_trial_ends_at: before.trial_ends_at, trial_ends_at: after.trial_ends_at,
      previous_status: before.status, status: after.status,
    } } });
    return "extended" as const;
  }, { timeout: 30000 });
}

try {
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(" ")}`);
  if (!Number.isSafeInteger(months) || months < 1 || months > 24) throw new Error("--months must be a whole number from 1 to 24");

  const { planned, unmanaged } = await plan();
  const targets = planned.filter(p => p.after && !p.alreadyDone);
  const count = (category: TrialExtensionCategory) => planned.filter(p => p.category === category).length;

  console.log(`${apply ? "APPLY" : "DRY RUN"} | +${months} calendar month(s) | campaign ${campaign} | ${now.toISOString()}`);
  for (const p of targets) {
    const purged = documentsMayBePurged(p.before) ? "  (free-plan documents may already be purged)" : "";
    console.log(`  ${p.tenantId}  ${p.category.padEnd(12)}  ${p.before.status.padEnd(7)}  ${day(p.before.trial_ends_at)} -> ${day(p.after!.trial_ends_at)}  ${p.name}${purged}`);
  }
  console.log(JSON.stringify({
    will_extend: targets.length,
    on_trial: count(TrialExtensionCategory.OnTrial),
    lapsed_trial: count(TrialExtensionCategory.LapsedTrial),
    revoked: count(TrialExtensionCategory.Revoked),
    revoked_included: includeRevoked,
    paid_untouched: count(TrialExtensionCategory.Paid),
    already_extended_in_campaign: planned.filter(p => p.alreadyDone && isTrialExtensionEligible(p.category, includeRevoked)).length,
    without_subscription_row: unmanaged,
  }, null, 2));

  if (!apply) console.log("Nothing was written. Re-run with --apply to extend these organizations.");
  else {
    const result = { extended: 0, skipped: 0, failed: 0 };
    for (const p of targets) {
      try { result[await extendOne(p.tenantId)]++; }
      catch (error) { result.failed++; console.error(`  failed ${p.tenantId}: ${error instanceof Error ? error.message : error}`); }
    }
    console.log(JSON.stringify(result, null, 2));
    if (result.failed) process.exitCode = 1;
  }
} catch (error) { console.error(error instanceof Error ? error.message : "Trial extension failed"); process.exitCode = 1; }
finally { await prisma.$disconnect(); }
