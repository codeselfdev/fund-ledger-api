import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const database = process.env.ORG_PLANS_TEST_DATABASE_URL; // a disposable, migrated database
process.env.DATABASE_URL = database ?? 'postgresql://unused:unused@127.0.0.1:1/unused';
process.env.JWT_SECRET ??= 'organization-plans-test-secret';
const plans = await import('../dist/modules/internal/organization-plans.service.js');
const now = new Date('2026-12-28T06:00:00Z');

test('plan rules: trials run on trial dates, paid plans on a period, and access ends at the end of the Dhaka day', () => {
  const trial = plans.nextSubscription(null, { package: 'custom', status: plans.PlanState.Trial, billing_cycle: 'yearly', access_until: '2027-06-30' }, now);
  assert.equal(trial.status, 'trial'); assert.equal(trial.package, 'custom'); assert.equal(trial.trial_ends_at, '2027-06-30T17:59:59.999Z'); assert.equal(trial.current_period_end_at, null);
  const paid = plans.nextSubscription(trial, { package: 'business', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2027-12-28' }, now);
  assert.equal(paid.status, 'active'); assert.equal(paid.current_period_end_at, '2027-12-28T17:59:59.999Z'); assert.equal(paid.trial_ends_at, trial.trial_ends_at, 'the trial history is kept');
  const back = plans.nextSubscription(paid, { package: 'starter', status: plans.PlanState.Trial, billing_cycle: 'monthly', access_until: '2027-01-15' }, now);
  assert.equal(back.current_period_end_at, null, 'a trial clears the paid period that would otherwise win');
  const expired = plans.nextSubscription(paid, { package: 'business', status: plans.PlanState.Expired, billing_cycle: 'yearly' }, now);
  assert.equal(expired.status, 'expired'); assert.equal(expired.current_period_end_at, paid.current_period_end_at);
  assert.throws(() => plans.nextSubscription(null, { package: 'free', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2027-01-01' }, now), /only be a trial/);
  assert.throws(() => plans.nextSubscription(null, { package: 'starter', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2026-12-27' }, now), /already passed/);
  assert.throws(() => plans.nextSubscription(null, { package: 'starter', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2027-02-30' }, now), /real calendar date/);
  assert.throws(() => plans.nextSubscription(null, { package: 'starter', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2040-01-01' }, now), /within 10 years/);
  assert.throws(() => plans.nextSubscription(null, { package: 'starter', status: plans.PlanState.Active, billing_cycle: 'yearly' }, now), /date access runs until/);
  assert.equal(plans.nextSubscription(null, { package: 'starter', status: plans.PlanState.Active, billing_cycle: 'yearly', access_until: '2026-12-28' }, now).current_period_end_at, '2026-12-28T17:59:59.999Z', 'today is allowed');
  assert.throws(() => plans.planChangeSchema.parse({ package: 'business', status: 'active', billing_cycle: 'yearly', access_until: '2027-01-01', reason: 'ok', expected_revision: 0 }), /at least 5 characters/);
});

test('an administrator sets and changes a plan with history, audit, revision checks and quota warnings', { skip: !database }, async () => {
  const { prisma } = await import('../dist/core/prisma/client.js');
  const { saveSubscription } = await import('../dist/core/subscription/subscription.repository.js');
  const ids = [];
  try {
    const email = `owner-${randomUUID()}@example.com`;
    const user = await prisma.user.create({ data: { name: 'Plan Owner', email } });
    const tenant = await prisma.tenant.create({ data: { name: `Plan Test ${randomUUID().slice(0, 8)}`, slug: `plan-test-${randomUUID()}` } }); ids.push(tenant.id);
    const owner = await prisma.tenantUser.create({ data: { tenantId: tenant.id, userId: user.id } });
    await prisma.tenant.update({ where: { id: tenant.id }, data: { contact: { owner_user_id: owner.id } } });
    await prisma.$transaction(tx => saveSubscription(tx, tenant.id, { status: 'trial', package: 'custom', billing_cycle: 'yearly', trial_starts_at: '2026-12-01T00:00:00Z', trial_ends_at: '2028-12-01T00:00:00Z', current_period_start_at: null, current_period_end_at: null, quota_reset_at: null, renewal_term_years: 1, updated_at: '2026-12-01T00:00:00Z' }, { event: 'test.seed' }));

    const found = await plans.listOrganizationPlans(0, email.slice(0, 18));
    assert.deepEqual(found.organizations.map(o => o.id), [tenant.id], 'search finds an organization by its owner\'s email');
    assert.equal(found.organizations[0].owner.email, email); assert.equal(found.organizations[0].plan.package, 'custom');

    let detail = await plans.organizationPlan(tenant.id);
    assert.equal(detail.revision, 1); assert.equal(detail.pending_invoices, 0); assert.equal(detail.history[0].event, 'test.seed');
    const change = { package: 'business', status: 'active', billing_cycle: 'yearly', access_until: '2027-12-31', reason: 'Offline payment received by bank transfer', expected_revision: 1, allow_over_quota: false };
    detail = await plans.setOrganizationPlan(tenant.id, plans.planChangeSchema.parse(change), 'master:operator');
    assert.equal(detail.revision, 2); assert.equal(detail.plan.package, 'business'); assert.equal(detail.subscription.status, 'active');
    assert.equal(detail.subscription.current_period_end_at, '2027-12-31T17:59:59.999Z');
    assert.equal(detail.history[0].event, plans.PlanEvent.Changed); assert.equal(detail.history[0].actor, 'master:operator');
    const audit = await prisma.internalAudit.findFirst({ where: { tenantId: tenant.id, action: plans.PlanEvent.Changed } });
    assert.equal(audit.actor, 'master:operator'); assert.equal(audit.metadata.reason, change.reason); assert.equal(audit.metadata.previous.package, 'custom');

    await assert.rejects(plans.setOrganizationPlan(tenant.id, plans.planChangeSchema.parse(change), 'master:operator'), /changed since you opened it/, 'a stale revision is refused');

    // Over the Starter limit of 2 businesses: refused unless the operator confirms.
    for (const n of [1, 2, 3]) await prisma.project.create({ data: { tenantId: tenant.id, name: `Business ${n}`, projectType: 'accounting', totalShares: 1 } });
    const down = { ...change, package: 'starter', expected_revision: 2, reason: 'Customer asked to move to Starter' };
    await assert.rejects(plans.setOrganizationPlan(tenant.id, plans.planChangeSchema.parse(down), 'master:operator'), /uses more than Starter allows \(businesses\)/);
    assert.equal((await plans.organizationPlan(tenant.id)).revision, 2, 'nothing changed');
    detail = await plans.setOrganizationPlan(tenant.id, plans.planChangeSchema.parse({ ...down, allow_over_quota: true }), 'master:operator');
    assert.equal(detail.plan.package, 'starter'); assert.equal(detail.usage.projects, 3);

    // The organization can now ask for Business itself: Starter is not Custom.
    const { selectPackage } = await import('../dist/modules/subscription/package-selection.service.js');
    const invoice = await selectPackage(tenant.id, owner.id, 'business', 'yearly');
    assert.equal(invoice.package, 'business'); assert.equal((await plans.organizationPlan(tenant.id)).pending_invoices, 1);
  } finally {
    for (const id of ids) await prisma.tenant.delete({ where: { id } }).catch(() => {});
    await prisma.$disconnect();
  }
});
