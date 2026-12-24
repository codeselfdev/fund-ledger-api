# Presentation demo data

One command creates a separate organization, **Fund Nesta Presentation** (`fund-nesta-presentation`), with a realistic project of every type. It never reads or changes another organization's records.

```sh
# preview, writes nothing
npm run demo:seed:prod -- --owner-email=you@example.com --member-email=you+member@example.com
# create it
npm run demo:seed:prod -- --owner-email=you@example.com --member-email=you+member@example.com --apply
```

Run it where the API runs (in production: a terminal in the API container), after `prisma migrate deploy`. It uses that server's `DATABASE_URL` and file storage; the first output line shows both. Locally use `npm run demo:seed`. Add `--only=fund_shares,construction` to choose types.

| Type | Project | Contents |
| --- | --- | --- |
| Fund / Shares | Shapla Heights Owners' Fund | 36 members, 5 past + 1 current installment, deposits with cheque images, building costs, notices, vote, meeting |
| Construction | Sunrise Heights Construction | The same members and installments, phases, contracts, running bills, materials, site logs |
| Land development | Meghna Green Land | The same members, land payments, stages, share sales, documents. Needs `LAND_DEVELOPMENT_ENABLED=true` |
| Accounting | Petra Traders | 18 customers, 10 items, six months of sales, purchases, quotations and orders |
| Billing | Green View Tower | 36 flats, six months of invoices, collections, complaints |
| Payroll & PF | Nesta Services Payroll | 24 employees, attendance, leave, five paid months and one prepared |
| Institute | Bright Future School | 36 students, 3 classes, routine, attendance, fees, published results. Needs `INSTITUTE_ENABLED=true` |

Every project also has a bank and a cash account, paid and pending expenses with categories, transfers, notices, and past and upcoming events. Event and vote reminders are marked as already sent, so the demo does not push to phones.

A type that is switched off is skipped; rerun with the same emails after enabling it and only that project is added.

- **Logins.** Both emails sign in with a normal emailed code, so use addresses you can open, or list both in `DEMO_ACCOUNT_EMAIL` to sign in with the fixed `DEMO_ACCOUNT_OTP` and send no email. The member is Tanvir Ahmed, M-001. In the school project he is also a parent.
- **Members.** 12 paid in full, 5 holding advance, 8 with only the current installment open, 3 awaiting approval, 5 one installment behind, 2 long overdue; the demo member has half of the current one left.
- **Safe contacts.** Demo numbers start with 010, which no Bangladeshi operator uses. Rows are written directly, so the command sends no email, SMS, push or WhatsApp message.
- **Sample papers.** Cheques and slips name a fictional bank and are marked SPECIMEN / DEMO.
- **Dates** follow the day of the run. The current installment falls due 8 days later, so seed shortly before a presentation.
- **Rerun.** Each project is written in one transaction and marked. A rerun finishes missing projects and leaves filled ones alone. For fresh dates, delete the demo organization first.
- Access is a complimentary trial with no project limit for 24 months. No payment or revenue is recorded.

Tests: `node --test tests/presentation-demo.integration.test.mjs` after a build. Set `PRESENTATION_TEST_DATABASE_URL` to a disposable migrated database to include the write test.
