// BulkSMSBD check for the API environment. Run it where the API runs (same env, same outgoing IP):
//   npm run sms:check -- 01913432359            config, database counts, account balance (sends nothing)
//   npm run sms:check -- 01913432359 --send     also sends one real test SMS to that number
//   npm run sms:check -- 01913432359 --reset    clears today's SMS count for that number (testing only)
// The API key is never printed.
import dotenv from 'dotenv';
import { createHash, randomInt } from 'node:crypto';
import { BULKSMSBD_DAILY_SCOPE, bulkSmsBdConfig, isBangladeshiMobile, sendBulkSmsBdOtp } from '../dist/modules/auth/bulksmsbd.js';
dotenv.config();

const PER_NUMBER_LIMIT = 2;
const MIGRATION = '20261207180000_sms_usage_scope_limits';
const MEANINGS = {
  202: 'SMS submitted successfully',
  1001: 'Invalid number',
  1002: 'Sender ID is not correct or is disabled',
  1003: 'A required field is missing (API key, sender ID, number or message)',
  1005: 'BulkSMSBD internal error',
  1006: 'Balance validity has expired',
  1007: 'Balance insufficient: recharge the BulkSMSBD account',
  1011: 'User not found: the API key is wrong',
  1012: 'Masking SMS must be sent in Bengali',
  1013: 'No gateway found for this sender ID on this API key',
  1031: 'Account not verified: contact BulkSMSBD',
  1032: 'IP not whitelisted: add this server\'s outgoing IP in the BulkSMSBD panel',
};
const args = process.argv.slice(2);
const flag = name => args.includes(name);
const rawNumber = args.find(arg => !arg.startsWith('--'));
let failures = 0;
const ok = text => console.log(`OK     ${text}`);
const info = text => console.log(`INFO   ${text}`);
const check = text => { failures++; console.log(`CHECK  ${text}`); };
const meaning = code => MEANINGS[code] ? ` (${MEANINGS[code]})` : '';

function normalize(value) {
  if (!value) return null;
  const digits = value.replace(/\D/g, '');
  if (/^01\d{9}$/.test(digits)) return `+880${digits.slice(1)}`;
  if (/^8801\d{9}$/.test(digits)) return `+${digits}`;
  return value.startsWith('+') ? `+${digits}` : null;
}
const smsDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

console.log('\n1. Configuration');
const config = bulkSmsBdConfig();
const key = process.env.BULKSMSBD_API_KEY?.trim();
key ? ok(`BULKSMSBD_API_KEY is set (${key.length} characters)`) : check('BULKSMSBD_API_KEY is missing in this environment');
process.env.BULKSMSBD_SENDER_ID?.trim() ? ok(`BULKSMSBD_SENDER_ID = ${process.env.BULKSMSBD_SENDER_ID.trim()}`) : check('BULKSMSBD_SENDER_ID is missing in this environment');
if (config) info(`API URL ${config.url}, platform daily cap ${config.dailyLimit}`);
else console.log('       Without both values the API never uses BulkSMSBD. Add them where the API container gets its environment, then restart it.');
info(`FIREBASE_WEB_API_KEY is ${process.env.FIREBASE_WEB_API_KEY?.trim() ? 'set' : 'not set'} (used for non-Bangladeshi numbers and older app builds)`);

const mobile = normalize(rawNumber);
const day = smsDay();
const scopes = [];
if (rawNumber) {
  console.log('\n2. Number');
  if (!mobile) check(`${rawNumber} is not a valid mobile number`);
  else if (isBangladeshiMobile(mobile)) { ok(`${mobile} is a Bangladeshi mobile, so it uses BulkSMSBD`); scopes.push(`signup:${createHash('sha256').update(mobile).digest('hex')}`); }
  else check(`${mobile} is not a Bangladeshi mobile (+8801[3-9]XXXXXXXX), so it uses Firebase instead`);
}

console.log('\n3. Database');
if (!process.env.DATABASE_URL) info('DATABASE_URL is not set here; skipped');
else {
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient();
  try {
    const [migration] = await db.$queryRaw`SELECT finished_at, rolled_back_at FROM _prisma_migrations WHERE migration_name = ${MIGRATION}`;
    migration?.finished_at && !migration.rolled_back_at ? ok(`Migration ${MIGRATION} is applied`) : check(`Migration ${MIGRATION} is not applied: deploy the latest API (it runs prisma migrate deploy on start)`);
    const checks = await db.$queryRaw`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'sms_daily_usage'::regclass AND contype = 'c'`;
    const old = checks.filter(row => /<=\s*2|BETWEEN/i.test(row.def));
    old.length ? check(`Old 0-2 limit still on sms_daily_usage (${old.map(row => row.conname).join(', ')}): every SMS after the 2nd of the day fails`) : ok('sms_daily_usage has no 0-2 limit');
    if (mobile) {
      const tenants = await db.$queryRaw`SELECT DISTINCT tu.tenant_id FROM tenant_users tu JOIN users u ON u.id = tu.user_id WHERE u.mobile = ${mobile} AND tu.is_active`;
      if (tenants.length) { scopes.length = 0; scopes.push(...tenants.map(row => `tenant:${row.tenant_id}`)); info(`This number has ${tenants.length} organization account(s), so the organization allowance applies`); }
      else info('No account uses this number yet, so the per-number signup allowance applies');
    }
    if (flag('--reset') && scopes.length) {
      const removed = await db.$executeRaw`DELETE FROM sms_daily_usage WHERE day = ${day}::date AND scope = ANY(${scopes})`;
      ok(`Cleared today's SMS count for this number (${removed} row${removed === 1 ? '' : 's'})`);
    }
    const rows = await db.$queryRaw`SELECT scope, count FROM sms_daily_usage WHERE day = ${day}::date AND scope = ANY(${[...scopes, BULKSMSBD_DAILY_SCOPE]})`;
    const count = scope => Number(rows.find(row => row.scope === scope)?.count ?? 0);
    const cap = config?.dailyLimit ?? 500;
    count(BULKSMSBD_DAILY_SCOPE) >= cap ? check(`Platform cap used up today: ${count(BULKSMSBD_DAILY_SCOPE)}/${cap}`) : ok(`Platform SMS today: ${count(BULKSMSBD_DAILY_SCOPE)}/${cap}`);
    for (const scope of scopes) {
      const label = scope.startsWith('tenant:') ? `Organization ${scope.slice(7)}` : 'This number (before signup)';
      count(scope) >= PER_NUMBER_LIMIT ? check(`${label} used today's ${PER_NUMBER_LIMIT} SMS. Add --reset to clear it for testing`) : ok(`${label}: ${count(scope)}/${PER_NUMBER_LIMIT} SMS today`);
    }
  } catch (error) {
    check(`Database check failed: ${error instanceof Error ? error.message.split('\n')[0] : error}`);
  } finally { await db.$disconnect(); }
}

if (config) {
  console.log('\n4. BulkSMSBD account');
  try {
    const ip = await (await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) })).json();
    info(`This server's outgoing IP is ${ip.ip}. It must be in BulkSMSBD's IP whitelist if your account uses one.`);
  } catch { info('Could not look up this server\'s outgoing IP'); }
  try {
    const response = await fetch(new URL('/api/getBalanceApi', config.url), {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ api_key: config.apiKey }), signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    let reply = null; try { reply = JSON.parse(text); } catch { /* not JSON */ }
    const code = Number(reply?.response_code);
    if (response.ok && code === 202) ok(`API key works. Balance: ${reply.balance ?? 'unknown'}`);
    else check(`Balance check refused: HTTP ${response.status}, code ${Number.isFinite(code) ? code : 'none'}${meaning(code)}${reply?.error_message ? `: ${String(reply.error_message).slice(0, 120)}` : reply ? '' : `: ${text.slice(0, 120)}`}`);
  } catch (error) {
    check(`Could not reach BulkSMSBD: ${error instanceof Error ? error.name === 'TimeoutError' ? 'timed out' : error.message : error}`);
  }
}

if (flag('--send')) {
  console.log('\n5. Test SMS');
  if (!config) check('Not sent: BulkSMSBD is not configured');
  else if (!mobile || !isBangladeshiMobile(mobile)) check('Not sent: give a Bangladeshi mobile, e.g. npm run sms:check -- 01XXXXXXXXX --send');
  else {
    const result = await sendBulkSmsBdOtp(config, mobile, String(randomInt(100000, 1000000)));
    if (result.ok) ok(`BulkSMSBD accepted a test SMS to ${mobile}. It should arrive within a minute. This test code can't be used to sign in, and today's allowance is unchanged.`);
    else { const code = Number(result.reason.match(/code (\d+)/)?.[1]); check(`BulkSMSBD did not send it: ${result.reason}${meaning(code)}`); }
  }
} else if (config && mobile) info('Add --send to send one real test SMS to this number');

console.log(failures ? `\n${failures} thing(s) to fix above.` : '\nEverything checked looks ready.');
process.exitCode = failures ? 1 : 0;
