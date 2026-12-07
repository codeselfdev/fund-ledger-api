import { prisma } from "../../core/prisma/client.js";
import { ApiError, badRequest, conflict, notFound, serviceUnavailable, unauthorized } from "../../core/http/api-error.js";
import { normalizedEmail, normalizedMobile, tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { identityGroup } from "../../core/security/linked-identity.js";
import { writeAudit } from "../../core/audit/audit.service.js";
import { createOtp, issueOtp, resolveFirebaseIdentity, verifyOtp } from "./auth.service.js";
import { BULKSMSBD_DAILY_SCOPE, bulkSmsBdConfig, isBangladeshiMobile, sendBulkSmsBdOtp } from "./bulksmsbd.js";
import { SMS_DAILY_LIMIT, releaseSms, reserveSmsScopes, smsDay } from "./otp-delivery.service.js";

/**
 * Linking another login of the same human (for example a mobile login and a Google login).
 * The other login's person record is pointed at this login's primary record only after its
 * contact is verified, so a person's project list only ever shows their own logins' projects.
 * Organization accounts and business data are not moved.
 */
type Contact = { kind: "mobile" | "email"; value: string };

export const linkCodeContact = (contact: Contact) => `link:${contact.kind === "mobile" ? "sms" : "email"}:${contact.value}`;

function parseContact(input: { mobile?: string; email?: string }): Contact {
  if (input.mobile) {
    const value = normalizedMobile(input.mobile);
    if (!value) throw badRequest("Enter a mobile number with country code.");
    return { kind: "mobile", value };
  }
  const value = normalizedEmail(input.email);
  if (!value) throw badRequest("Enter a valid email address.");
  return { kind: "email", value };
}

const masked = (contact: Contact) => contact.kind === "email"
  ? contact.value.replace(/^(.)(.*)(@.*)$/, "$1***$3")
  : `${contact.value.slice(0, 7)}****${contact.value.slice(-2)}`;

async function linkTarget(accountId: string, contact: Contact) {
  const actor = await tenantAccounts(prisma).findUniqueOrThrow({ where: { id: accountId } });
  const group = await identityGroup(actor.userId);
  const person = await prisma.user.findUnique({
    where: contact.kind === "mobile" ? { mobile: contact.value } : { email: contact.value },
    select: { id: true, linkedToId: true, isActive: true }
  });
  if (!person || person.isActive === false) {
    throw notFound(contact.kind === "mobile" ? "No other Fund Nesta login uses this mobile number." : "No other Fund Nesta login uses this email.");
  }
  const targetRoot = person.linkedToId ?? person.id;
  if (group.personIds.includes(person.id) || targetRoot === group.rootId) throw conflict("This login is already linked to you.");
  return { actor, group, targetRoot };
}

export async function requestIdentityLink(accountId: string, input: { mobile?: string; email?: string }) {
  const contact = parseContact(input);
  const { group } = await linkTarget(accountId, contact);
  if (contact.kind === "email") {
    const otp = await issueOtp(linkCodeContact(contact), contact.value);
    if (!otp.emailed) throw serviceUnavailable("Could not send the code by email. Please try again later.");
    return { sent: true, delivery: "email" as const, destination: masked(contact) };
  }
  if (!isBangladeshiMobile(contact.value)) throw badRequest("Codes by SMS work for Bangladeshi mobile numbers. Link this login with its email or Google instead.");
  const config = bulkSmsBdConfig();
  if (!config) throw serviceUnavailable("SMS codes are not set up yet. Link this login with its email instead.");
  const day = smsDay();
  const scopes = [`link:${group.rootId}`, BULKSMSBD_DAILY_SCOPE];
  const reservation = await reserveSmsScopes([{ scope: scopes[0], limit: SMS_DAILY_LIMIT }, { scope: BULKSMSBD_DAILY_SCOPE, limit: config.dailyLimit }], day);
  if (!reservation.ok && reservation.full === scopes[0]) {
    throw new ApiError(429, "SMS_DAILY_LIMIT", "You have used today's 2 linking SMS. Link with email or Google, or try again tomorrow.");
  }
  if (!reservation.ok) throw serviceUnavailable("SMS is unavailable right now. Link with email or Google instead.");
  const code = await createOtp(linkCodeContact(contact));
  const result = await sendBulkSmsBdOtp(config, contact.value, code);
  if (!result.ok) {
    console.error(`[sms] BulkSMSBD did not accept a link code (${result.reason})`);
    if (result.refused) await releaseSms(scopes, day);
    throw serviceUnavailable("Could not send the SMS. Try again, or link with email or Google.");
  }
  return { sent: true, delivery: "sms" as const, destination: masked(contact) };
}

export async function confirmIdentityLink(accountId: string, input: { mobile?: string; email?: string; otp?: string; id_token?: string }) {
  let contact: Contact;
  if (input.id_token) {
    let identity: Awaited<ReturnType<typeof resolveFirebaseIdentity>>;
    try { identity = await resolveFirebaseIdentity(input.id_token); }
    catch { throw unauthorized("Google sign-in could not be verified."); }
    const email = identity.provider === "google" && identity.emailVerified === true ? normalizedEmail(identity.email) : null;
    if (!email) throw unauthorized("Use a Google account with a verified email.");
    contact = { kind: "email", value: email };
  } else {
    contact = parseContact(input);
    if (!await verifyOtp(linkCodeContact(contact), input.otp)) throw unauthorized("Invalid or expired code.");
  }
  const { actor, group, targetRoot } = await linkTarget(accountId, contact);
  const target = await identityGroup(targetRoot);
  const [mine, theirs] = await Promise.all([
    tenantAccounts(prisma).findMany({ where: { userId: { in: group.personIds }, isActive: true }, include: { tenant: { select: { name: true } } } }),
    tenantAccounts(prisma).findMany({ where: { userId: { in: target.personIds }, isActive: true }, include: { tenant: { select: { name: true } } } })
  ]);
  // One human has one account per organization; two accounts in one organization need a manual merge.
  const shared = theirs.find(account => mine.some(own => own.tenantId === account.tenantId));
  if (shared) {
    const name = (shared as { tenant?: { name?: string | null } }).tenant?.name;
    throw conflict(`Both logins already have an account in ${name ?? "the same organization"}. Contact support to merge them.`);
  }
  await prisma.user.updateMany({ where: { OR: [{ id: targetRoot }, { linkedToId: targetRoot }] }, data: { linkedToId: group.rootId } });
  await writeAudit({
    tenantId: actor.tenantId, actorUserId: actor.id, action: "auth.identity_linked", entityType: "user", entityId: targetRoot,
    after: { root_id: group.rootId, linked_person_ids: target.personIds, method: input.id_token ? "google" : contact.kind }
  });
  return { linked: true, identity_root_id: group.rootId, organizations: new Set([...mine, ...theirs].map(account => account.tenantId)).size };
}
