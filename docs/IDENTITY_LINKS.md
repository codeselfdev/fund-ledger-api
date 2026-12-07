# Linking another login of the same person

One human can end up with two person records, for example a mobile login for one organization and a Google login for another. Each record lists only its own organizations, so the app's project switcher shows only part of what that person can open.

## How a link works

- `users.linked_to_id` (migration `20261207120000_identity_links`) points a person record at a primary record. Linked records keep their own mobile, email and password, so every login keeps working. Organization accounts (`tenant_users`) and business data are not moved.
- `linkedIdentityUsers` (core/security/linked-identity.ts) gathers active organization accounts from the whole group. Login, `GET /v1/projects` (rows now include `tenant_name`), `GET /v1/auth/me` and `POST /v1/auth/switch-project` all use it, so they list and switch between the group's organizations. `identity_root_id` is the primary record, the same whichever linked login is signed in.
- A person only ever sees projects where one of their own linked logins has an active role. A login joins the group only after its contact is verified.

## API (authenticated, not available in support sessions)

- `POST /v1/auth/link/request { mobile } | { email }` checks that another person record uses the contact, then sends a 6-digit code: by BulkSMSBD for Bangladeshi mobiles (2 per person group per Asia/Dhaka day, plus the platform cap) or by email. Codes are stored under `link:sms:` / `link:email:` and can never sign anyone in.
- `POST /v1/auth/link/confirm { mobile|email, otp } | { id_token }` verifies the code (or a Google ID token with a verified email), refuses your own login (409), an already linked login (409) and logins that both have an account in the same organization (409, needs a manual merge), then points the other group at this group's primary record and writes the `auth.identity_linked` audit entry. Response: `{ linked, identity_root_id, organizations }`.
- `POST /v1/projects/owned-organization` keeps creating the new owner account on the signed-in login's own person record.

Unlinking is not offered in the app; clear `users.linked_to_id` for the affected records if a link must be undone.

Validation: `npm run build && node --test tests/identity-link.routes.test.mjs tests/google-onboarding.routes.test.mjs tests/impersonation.routes.test.mjs tests/organization-billing.routes.test.mjs`
