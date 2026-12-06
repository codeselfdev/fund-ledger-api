import test from 'node:test';
import assert from 'node:assert/strict';
import {extendTrial,trialExtensionCategory,TrialExtensionCategory} from '../dist/core/subscription/trial-extension.js';
import {evaluateSubscription,createOneMonthTrial,renewTenantSubscription} from '../dist/core/subscription/subscription.service.js';
const now=new Date('2026-12-06T17:00:00.000Z');
const trial=(starts,overrides={})=>({...createOneMonthTrial(new Date(starts)),renewal_term_years:1,quota_reset_at:null,...overrides});
test('a running trial moves three calendar months from its current end',()=>{
 const before=trial('2026-11-20T08:00:00Z');
 assert.equal(trialExtensionCategory(before,now),TrialExtensionCategory.OnTrial);
 const after=extendTrial(before,{months:3,now});
 assert.equal(after.trial_ends_at,'2027-03-20T08:00:00.000Z');
 assert.equal(after.status,'trial');assert.equal(after.package,'free');assert.equal(after.trial_starts_at,before.trial_starts_at);
});
test('month-end trial dates are clamped rather than rolling into the next month',()=>{
 const after=extendTrial(trial('2026-11-30T10:00:00Z'),{months:3,now});
 assert.equal(after.trial_ends_at,'2027-03-30T10:00:00.000Z');
 assert.equal(extendTrial(trial('2026-11-30T10:00:00Z',{trial_ends_at:'2026-12-31T10:00:00.000Z'}),{months:2,now}).trial_ends_at,'2027-02-28T10:00:00.000Z');
});
test('lapsed trials, including ones still in grace, restart from now and regain access',()=>{
 for(const starts of ['2026-11-03T00:00:00Z','2026-07-01T00:00:00Z']){
  const before=trial(starts);
  assert.equal(trialExtensionCategory(before,now),TrialExtensionCategory.LapsedTrial);
  const after=extendTrial(before,{months:3,now});
  assert.equal(after.trial_ends_at,'2027-03-06T17:00:00.000Z');
  const access=evaluateSubscription({subscription:after},now);
  assert.equal(access.has_access,true);assert.equal(access.access_phase,'trial');
 }
});
test('paid organizations are never changed',()=>{
 const paid=renewTenantSubscription({},new Date('2026-10-01T00:00:00Z'),{package:'starter',billing_cycle:'yearly'}).subscription;
 assert.equal(trialExtensionCategory(paid,now),TrialExtensionCategory.Paid);
 assert.equal(extendTrial(paid,{months:3,now,includeRevoked:true}),null);
 const lapsedPaid={...paid,status:'expired',current_period_end_at:'2026-11-01T00:00:00.000Z'};
 assert.equal(extendTrial(lapsedPaid,{months:3,now,includeRevoked:true}),null);
});
test('revoked or zero-day trials are only reopened when explicitly included',()=>{
 const revoked=trial('2026-11-20T08:00:00Z',{status:'expired'});
 assert.equal(trialExtensionCategory(revoked,now),TrialExtensionCategory.Revoked);
 assert.equal(extendTrial(revoked,{months:3,now}),null);
 const reopened=extendTrial(revoked,{months:3,now,includeRevoked:true});
 assert.equal(reopened.status,'trial');assert.equal(reopened.trial_ends_at,'2027-03-20T08:00:00.000Z');
 assert.equal(evaluateSubscription({subscription:reopened},now).has_access,true);
});
test('invalid month counts are rejected',()=>{
 for(const months of [0,-1,Number.NaN])assert.throws(()=>extendTrial(trial('2026-11-20T08:00:00Z'),{months,now}));
});
