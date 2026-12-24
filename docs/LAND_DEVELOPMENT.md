# Land development API

A `land_development` project is a group of people who book a piece of land, develop it in stages (boundary, soil test, plans, RAJUK approval, legal work), sell shares of it to outside buyers, and use that money to pay the land seller what is still owed. It runs on the Fund / Shares engine, so members, shares, dues, deposits, advances, expenses, income, accounts and approvals all work as they do for `fund_shares`. The land module adds stages, contribution calls, share sales and project documents on top.

The module is `src/modules/land`, mounted at `/v1/land`. Every route requires the active project (`X-Project-Id`) to be a land development project.

## Feature flag

`LAND_DEVELOPMENT_ENABLED` defaults to `false`. While it is off, the API refuses to create a land development project, at sign-up and from the project sheet. Existing land projects keep working. Turn it on only after the migration and the app release below are live.

## Data

The migration `20261224120000_land_development` is additive:

- `land_development` is added to `ProjectType`. `projects.land_settings` (JSON) holds the land details: name, location, mouza, dag and khatian numbers, area and unit, seller, agreed price, booking date, planned uses, and the share launch (shares for sale, price per share, launch date).
- `land_stages`: one row per stage, unique on (project, key), with status, budget (taka, never negative), notes and start/finish dates. New projects get 11 default stages, from land booking to handover. The dates are set automatically when the status changes.
- `land_links` tie existing ledger rows (expense, income, schedule) to a stage, unique on (project, entry type, entry id). The purpose is `general`, `land_price` (an expense that pays the land seller), `contribution` (a schedule raised as a call) or `share_sale` (income from a buyer). Deleting a stage clears the link's stage. A sale with payments cannot be deleted.
- `land_share_sales`: buyer, shares, price per share and total. The database checks that the total equals shares × price.
- `land_documents`: an uploaded file with a category (deed, sale agreement, mutation/khatian, survey map, soil test, concept plan, architectural and structural drawings, RAJUK approval, legal, receipt, share certificate, other), an optional stage and an optional ledger entry it supports. Removal is a soft delete.

## How the money works

- **Contribution calls** are schedules with a per-member amount on each due. The amount is split by ownership shares, split equally, or typed per member. The split uses whole taka; any remainder goes to the largest fractions, with ties going to the earlier member. Members pay calls with normal deposits. Advance deposits are applied to new calls automatically, in the same transaction that creates the dues.
- **Any amount, any time**: members can deposit in advance as they already can in fund projects.
- **Land seller payments** are normal expenses (with their approval flow) tagged `land_price`. The overview shows the agreed price, the amount paid, the amount approved or waiting but not yet paid, and the remaining balance.
- **Share sales**: a sale records the buyer, shares and price. Each buyer payment is income in the chosen account, with the source "Share sale · buyer". It is serializable and idempotent on `request_key`, and it is refused if it would exceed what the buyer owes. A sale can be cancelled only before any payment.
- **Overview**: total cost = expenses paid + expenses pending + land price still owed. Expected sale value = sold value + unsold shares × launch price. Projected surplus = expected sale value − total cost. Members see only their own position. Staff (owner, admin, accountant, approver, auditor, cashier) see every member.

## Documents

Attaching a document is optional for every transaction. `GET /v1/land/missing-documents` lists what has no proof yet: expenses with no receipt, deposits with no proof, and income with no linked land document. The app shows this as the "Without a document" list, with an Attach action.

Uploads use `POST /v1/uploads` with purpose `land_document` (image or PDF, land projects only). Files are read through `/v1/uploads/:fileId/view`.

## Endpoints

| Method and path | Who |
| --- | --- |
| `GET /overview` | anyone in the project; members see only their own row |
| `PUT /settings` | admin |
| `GET /stages` | anyone in the project |
| `POST /stages`, `PATCH /stages/:id` | approver, admin |
| `POST /stages/seed` | admin (adds any missing default stages) |
| `GET /calls` | staff, cashier |
| `POST /calls/preview`, `POST /calls` | approver, admin |
| `GET /links` | staff, cashier |
| `PUT /links` | accountant, approver, admin |
| `GET /sales` | staff, cashier |
| `POST /sales`, `POST /sales/:id/payments` | accountant, approver, admin |
| `PATCH /sales/:id` (cancel) | approver, admin |
| `GET /documents` | anyone in the project |
| `POST /documents` | accountant, approver, cashier, admin |
| `DELETE /documents/:id` | admin removes any; accountants, approvers and cashiers remove only what they added |
| `GET /missing-documents` | staff, cashier |

Owners always pass. "Staff" means accountant, approver, auditor and admin. Menu access uses four new menus: `land_project`, `land_calls`, `land_sales` and `land_documents`. Every fund menu also applies to land projects.

## Rollout

1. Apply the migration: `npx prisma migrate deploy`.
2. `npm run prisma:generate` and `npm run build`, then deploy the API with `LAND_DEVELOPMENT_ENABLED=false`.
3. Release the app version that includes the land screens (branch `land-development-project` in FundLedgerMobile).
4. Set `LAND_DEVELOPMENT_ENABLED=true`.

## Validation

```sh
npm run prisma:generate
npm run build
node --test tests/land.policy.test.mjs tests/project-approval-flow.test.mjs
PGLITE_MODULE_PATH=/path/to/node_modules/@electric-sql/pglite/dist/index.js node --test tests/land-migration.test.mjs
```

The migration test runs the SQL in an embedded PostgreSQL (PGlite) and checks the unique keys, the budget and sale-total checks, the restrict and set-null rules and the cascade on project deletion. It is skipped when `PGLITE_MODULE_PATH` is not set. The routes have not yet been run against a live database.
