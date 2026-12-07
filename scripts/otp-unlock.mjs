// Support tool for logins locked by wrong one-time codes (5 a day; locked after 10 in a row).
// Run it where the API runs:
//   npm run otp:unlock -- --list               locked logins and today's daily blocks
//   npm run otp:unlock -- --list 0191          search by part of a mobile or email
//   npm run otp:unlock -- 01913432359          unlock a mobile (also accepts +8801…)
//   npm run otp:unlock -- name@example.com     unlock an email
// Confirm who is asking before you unlock. The admin page /support/admin → Locked logins does the same.
import dotenv from 'dotenv';
dotenv.config();
const { listOtpLocks, otpGuardContact, unlockOtpContact } = await import('../dist/modules/auth/otp-attempts.service.js');
const { prisma } = await import('../dist/core/prisma/client.js');

const args = process.argv.slice(2);
try {
  if (!args.length || args[0] === '--list') {
    const { locks } = await listOtpLocks({ search: args[1] ?? '' });
    if (!locks.length) console.log('No locked logins.');
    for (const lock of locks) {
      const state = lock.locked ? `LOCKED since ${lock.locked_at ?? 'unknown'}` : `blocked for today (${lock.wrong_codes_today} wrong codes)`;
      console.log(`${lock.value.padEnd(32)} ${state} · ${lock.wrong_codes_in_a_row} in a row${lock.people.length ? ` · ${lock.people.join(', ')}` : ''}`);
    }
  } else {
    const value = args[0];
    const contact = value.includes('@') ? otpGuardContact({ email: value }) : otpGuardContact({ mobile: value });
    const result = await unlockOtpContact(contact);
    await prisma.internalAudit.create({ data: { actor: `cli:${process.env.USER ?? 'support'}`, action: 'support.otp_unlock', metadata: { contact, unlocked: result.unlocked } } });
    console.log(result.unlocked ? `Unlocked ${contact.replace(/^\w+:/, '')}. They can request a new code now.` : `${contact.replace(/^\w+:/, '')} was not locked.`);
  }
} finally {
  await prisma.$disconnect();
}
