# Login activity and daily OTP SMS allowance

Apply `20261018090000_login_activity_sms_limit`, regenerate Prisma Client and deploy the API before releasing the updated mobile and administration apps.

The `users` table gains nullable `last_login_at`, `last_login_platform` (`android`, `ios`, `web`, `unknown`) and `last_active_at`. Successful OTP, Google, account-selection and self-signup sessions record login metadata. Provisioning a customer or rotating a session while switching projects does not count as a login. Authenticated requests refresh activity at most once per minute per user, with a conditional database write so concurrent requests cannot move the value backwards. Historical users remain null until their next login/activity; timestamps are stored in UTC. The mobile client includes `X-Client-Platform` on JSON and upload requests; older clients use a user-agent best effort.

`POST /v1/auth/otp/request` accepts `{ mobile, recaptcha_token?, signup? }`, where mobile includes its country code. The API asks for reCAPTCHA only when an SMS allowance remains, then makes Firebase's `accounts:sendVerificationCode` request itself. Configure `FIREBASE_WEB_API_KEY` with a key for the same Firebase project as the mobile app; its application restrictions must permit this server-side call. SMTP configuration is required for email delivery. Without a Firebase key, the existing email path is used.

The allowance is **two SMS attempts per tenant per Asia/Dhaka calendar day**, shared by all of its users. Atomic PostgreSQL upserts reserve slots before provider calls, including concurrent calls on different API instances. Provider failures/timeouts consume the slot because a send may already have been accepted; configured email is attempted after an SMS failure. Slots survive restarts and are not consumed by reCAPTCHA preflight, Google login or email delivery. For a number shared by several organizations, one send reserves a slot in every matching organization; if any is exhausted, delivery falls back to email. Before signup creates a tenant, retries are limited to two per day under a hashed phone scope.

After the allowance is used, codes go only to the account's existing email. The response identifies `delivery: "email"`, `masked_email` and `sms_limit_reached`. A missing email returns HTTP 429 with `SMS_DAILY_LIMIT`; SMTP failure returns 503 instead of claiming delivery. Email OTPs cannot cross between different identities sharing a mobile number; those users must continue with Google. Production responses never contain a development code. Successful SMS responses return `delivery: "sms"` and a Firebase `verification_id`; the mobile app confirms the code with Firebase and submits its ID token through the existing login flow.

The cap covers API-mediated sends. **Older released clients that call Firebase directly bypass this API quota.** Upgrade/retire those clients during rollout. Firebase's public phone-auth endpoint itself cannot enforce an application tenant's quota; a provider-level blocking policy is needed if a strict cap must also cover legacy or independently constructed direct Firebase calls.

## BulkSMSBD for Bangladeshi mobiles

When `BULKSMSBD_API_KEY` and `BULKSMSBD_SENDER_ID` are set, a request with `backend_sms: true` for a Bangladeshi mobile (`+8801[3-9]XXXXXXXX`) is sent through BulkSMSBD instead of Firebase. Other numbers, and older app builds that do not send `backend_sms`, keep the Firebase/email flow.

- The API creates a 6-digit code (5-minute expiry), stores only its bcrypt hash under `sms:+880…`, and POSTs `Your Fund Nesta OTP is 123456` to `https://bulksmsbd.net/api/smsapi` with `type=text`, `number=8801…` and `senderid`. The API key is sent in the HTTPS body, never in a URL or log. Only `response_code` 202 counts as accepted.
- The response is `{ sent: true, delivery: "sms" }` with no `verification_id`; the app signs in with `POST /v1/auth/login { mobile, otp }`.
- SMS codes prove the phone, so they behave like Firebase phone tokens: an unregistered mobile gets a `signup_token`, and a mobile shared by several accounts gets account selection. Email-fallback codes keep their stricter rules and can never be used as SMS codes, or the reverse.
- No reCAPTCHA is involved. Sends still use the two-per-tenant (or two-per-number before signup) daily allowance and the route's 10-per-minute IP limit, plus a platform-wide daily cap `BULKSMSBD_DAILY_LIMIT` (default 500) on the `provider:bulksmsbd` scope. The person's allowance and the platform cap are reserved in one transaction, so a capped request uses up neither. A rejection, timeout or exhausted cap falls back to the account email, as with Firebase failures.
- When BulkSMSBD answers with a refusal code, nothing was sent, so the reserved slots are given back. A timeout or unreadable reply keeps them, because the SMS may have been delivered.
- If BulkSMSBD returns 1032 (IP not whitelisted), add the API server's outbound IP in the BulkSMSBD panel.

### Checking BulkSMSBD on a server

Run the check inside the API container, so it uses the same environment and outgoing IP as the API (`docker exec -it <api-container> npm run sms:check -- 01XXXXXXXXX`):

```sh
npm run sms:check -- 01XXXXXXXXX          # config, migration, today's counts, outgoing IP, balance; sends nothing
npm run sms:check -- 01XXXXXXXXX --send   # also sends one real test SMS (does not use the allowance; the code cannot sign in)
npm run sms:check -- 01XXXXXXXXX --reset  # clears today's count for that number, for testing
```

Each line is `OK`, `INFO` or `CHECK`, and a refusal is shown with BulkSMSBD's code and meaning (for example 1007 balance, 1011 wrong API key, 1032 IP not whitelisted). The API key is never printed. Production also logs `[sms] BulkSMSBD did not accept the OTP (http …, code …)` for every refused send.

Organization summaries include `owner` (name, optional email/mobile, login time/platform) and `last_active_at`. The owner is the earliest active owner account, including owners without a financial Member record. Google placeholder mobiles are omitted. Organization last active is the latest authenticated activity across all of its users, including web sessions. The internal operator authentication remains unchanged.

Validation:

```sh
npm run build
node --test tests/login-activity-sms.test.mjs tests/migration-integrity.test.mjs
# Apply migrations to a disposable test database first. Never point this at production.
SMS_TEST_DATABASE_URL=postgresql://.../quota_test node --test tests/login-activity-sms.integration.test.mjs
```

The PostgreSQL tests cover 20 simultaneous reservations (exactly two accepted), all-or-nothing shared scopes, persistence across connections, date reset and stored login/activity metadata. SMS/email providers are mocked in the service tests. No live OTP is sent by these checks.

Firebase contracts: [sendVerificationCode](https://docs.cloud.google.com/identity-platform/docs/reference/rest/v1/accounts/sendVerificationCode), [PhoneAuthProvider](https://firebase.google.com/docs/reference/js/auth.phoneauthprovider).
