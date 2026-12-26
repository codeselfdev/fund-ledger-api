import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.JWT_SECRET ??= 'invitation-email-test';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@127.0.0.1:1/unused';
const { projectInvitationEmailContent } = await import('../dist/core/invitations/project-invitation.service.js');

const base = { to: 'arif@example.com', tenantId: 't', projectId: 'p', role: 'member', memberId: 'm', inviteeName: 'Arif <Foysal>', projectName: 'Shuvra Chaya', email: 'arif@example.com', mobile: '+8801718728300' };

test('every invitation email carries the Google Play page, the web app, and the invitation link', () => {
  const mail = projectInvitationEmailContent({ ...base, invitationLink: 'fundnesta://invite?project_id=p', appDownloadLink: 'fundnesta://invite?project_id=p' });
  assert.equal(mail.subject, 'Join Shuvra Chaya on Fund Nesta');
  const play = process.env.ANDROID_APP_URL ?? 'https://play.google.com/store/apps/details?id=com.fundnesta.appnesta.app';
  const web = process.env.WEB_APP_URL ?? 'https://fundnesta.appnesta.com';
  for (const body of [mail.text, mail.html]) {
    assert.ok(body.includes(play), 'Google Play link'); assert.ok(body.includes(web), 'web app link');
    assert.ok(body.includes('fundnesta://invite?project_id=p'), 'invitation link');
  }
  assert.match(mail.text, /Android: install Fund Nesta from Google Play/);
  assert.match(mail.text, /iPhone or computer: open Fund Nesta in your browser/);
  assert.doesNotMatch(mail.text, /Download or open the app/, 'no duplicate link when no separate download page is set');
  assert.match(mail.html, /Arif &lt;Foysal&gt;/, 'names are escaped');
});

test('a separate download page, when configured, is added once', () => {
  const mail = projectInvitationEmailContent({ ...base, invitationLink: 'fundnesta://invite', appDownloadLink: 'https://appnesta.com/download' });
  assert.match(mail.text, /Download or open the app: https:\/\/appnesta.com\/download/);
  assert.equal(mail.html.split('https://appnesta.com/download').length - 1, 1);
});
