import { Router, type Response } from "express";
import type { Role } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, forbidden, notFound } from "../../core/http/api-error.js";
import { prisma } from "../../core/prisma/client.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateParams } from "../../core/validation/validate.js";
import { dhakaToday } from "../expenses/expense-input.js";
import { LAND_STAGE_STATUSES, landSettings, stakeParts, type LandSettings } from "./land.policy.js";
import { canSeeAllMembers, landOverview, listDistributions, listSales } from "./land.service.js";
import { buildLandPdf, longDate, taka, type LandPdf, type PdfBlock } from "./land.pdf.js";

/** English letters and statements built from the project's records. Mounted inside the land router. */
const router = Router();
type Scope = { tenantId: string; projectId: string };
const scopeOf = (auth: { tenantId: string; projectId: string }) => ({ tenantId: auth.tenantId, projectId: auth.projectId });
const ref = (prefix: string, id: string) => `${prefix}-${id.slice(-6).toUpperCase()}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const STAGE_STATUS_LABEL: Record<(typeof LAND_STAGE_STATUSES)[number], string> = { not_started: "Not started", in_progress: "In progress", done: "Done", skipped: "Skipped" };

async function letterhead(scope: Scope) {
  const [tenant, project] = await Promise.all([
    prisma.tenant.findUniqueOrThrow({ where: { id: scope.tenantId }, select: { name: true } }),
    prisma.project.findFirstOrThrow({ where: { id: scope.projectId, tenantId: scope.tenantId }, select: { name: true, address: true, landSettings: true } })
  ]);
  return { organization: tenant.name, project: project.name, address: project.address, settings: landSettings(project.landSettings) };
}

/** Where the land is, in one line: name, location, mouza, dag, khatian and area. */
function landLine(s: LandSettings) {
  return [s.land_name, s.location, s.mouza && `Mouza ${s.mouza}`, s.dag_numbers && `Dag ${s.dag_numbers}`, s.khatian && `Khatian ${s.khatian}`, s.area && `${s.area} ${s.area_unit}`].filter(Boolean).join(" · ");
}

async function sendPdf(res: Response, name: string, spec: LandPdf) {
  const pdf = await buildLandPdf(spec);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/[^A-Za-z0-9_-]+/g, "-")}.pdf"`);
  return res.status(200).send(pdf);
}

async function saleFor(scope: Scope, id: string) {
  const sale = (await listSales(scope, id))[0];
  if (!sale) throw notFound("Share sale not found");
  return sale;
}
const buyerLines = (sale: { buyer_mobile: string | null; buyer_email: string | null; buyer_address: string | null }) => [sale.buyer_address ?? "", [sale.buyer_mobile, sale.buyer_email].filter(Boolean).join(" · ")];

/** The agreed terms of a share sale: buyer, category, price and payment plan. */
router.get("/sales/:id/agreement.pdf", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const scope = scopeOf(requireProjectContext(req)), head = await letterhead(scope), sale = await saleFor(scope, String(req.params.id));
  if (sale.status === "requested") throw badRequest("This request is still waiting for the owner or an admin");
  // An investor who took shares in their own name gets a confirmation instead of a sale agreement.
  if (sale.investor_member_id) {
    const free: PdfBlock[] = [
      { kind: "paragraph", text: `This records that ${sale.buyer_name}, an investor in ${head.project}, takes ${plural(sale.shares, "share")}${sale.category ? ` in the ${sale.category.name} category` : ""} in their own name, at no cost.` },
      { kind: "facts", rows: [["Land", landLine(head.settings) || head.project], ["Share category", sale.category?.name ?? "Equal shares"], ["Shares taken", String(sale.shares)], ["Price", "Free (investor's own share)"], ["Date", longDate(sale.sale_date)]] },
      { kind: "heading", text: "Terms" },
      { kind: "paragraph", text: "1. The shares are the investor's own and carry no price or payments to the project." },
      { kind: "paragraph", text: "2. Units of a category are given to its shareholders by a recorded lottery, one unit per share, and handed over when ready." },
      { kind: "paragraph", text: "3. The investor joins the shareholders' project, which runs the property after the sale. Their part of the project's profit is unchanged by this." },
      { kind: "note", text: "Generated from the project's records. Where a separate deed or agreement has been signed, that document prevails." },
      { kind: "signatures", names: [`For ${head.project}`, sale.buyer_name, "Witness"] }
    ];
    return sendPdf(res, `share-confirmation-${sale.buyer_name}`, { title: "Investor share confirmation", reference: ref("IS", sale.id), date: sale.sale_date, ...head, to: { name: sale.buyer_name, lines: buyerLines(sale) }, blocks: free });
  }
  const blocks: PdfBlock[] = [
    { kind: "paragraph", text: `This records the share sale agreed between ${head.project} (the project) and ${sale.buyer_name} (the buyer).` },
    { kind: "facts", rows: [
      ["Land", landLine(head.settings) || head.project], ["Share category", sale.category?.name ?? "Equal shares"], ["Shares bought", String(sale.shares)],
      ["Price per share", taka(sale.price_per_share)], ["Total price", taka(sale.total_amount)], ["Sale date", longDate(sale.sale_date)],
      ["Paid so far", taka(sale.collected)], ["Still to pay", taka(sale.receivable)]
    ] },
    { kind: "heading", text: "Payment plan" },
    { kind: "table", columns: ["Payment", "Due on", "Amount", "Paid", "Status"], widths: [3, 2, 2, 2, 1.6], right: [2, 3],
      rows: sale.plan.map((row) => [row.label, longDate(row.due_date), taka(row.amount), taka(row.paid), row.status.replace(/^\w/, (c) => c.toUpperCase())]) },
    { kind: "heading", text: "Terms" },
    { kind: "paragraph", text: `1. The buyer buys ${plural(sale.shares, "share")}${sale.category ? ` in the ${sale.category.name} category` : ""} for ${taka(sale.total_amount)}, paid as in the plan above.` },
    { kind: "paragraph", text: "2. Each payment is made to the project's account and receipted. A late payment stays due until it is paid." },
    { kind: "paragraph", text: "3. Units of a category are given to its buyers by a recorded lottery, one unit per share. Possession is handed over when the unit is ready and the price is paid in full." },
    { kind: "paragraph", text: "4. The buyer joins the shareholders' project, which runs the property after the sale." },
    { kind: "note", text: "Generated from the project's records. Where a separate deed or agreement has been signed, that document prevails." },
    { kind: "signatures", names: [`For ${head.project}`, sale.buyer_name, "Witness"] }
  ];
  return sendPdf(res, `share-agreement-${sale.buyer_name}`, { title: "Share sale agreement", reference: ref("SA", sale.id), date: sale.sale_date, ...head, to: { name: sale.buyer_name, lines: buyerLines(sale) }, blocks });
}));

/** Confirms which units a buyer was allotted, and by which lottery. */
router.get("/sales/:id/allotment-letter.pdf", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const scope = scopeOf(requireProjectContext(req)), head = await letterhead(scope), sale = await saleFor(scope, String(req.params.id));
  const units = await prisma.landUnit.findMany({ where: { ...scope, saleId: sale.id }, include: { draw: { select: { createdAt: true, seed: true } }, category: { select: { name: true } } } });
  if (!units.length) throw badRequest("No unit is allotted to this buyer yet. Run the lottery for their category first.");
  units.sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }));
  const draws = [...new Map(units.filter((unit) => unit.draw).map((unit) => [unit.draw!.seed, unit.draw!])).values()];
  const blocks: PdfBlock[] = [
    { kind: "paragraph", text: `Dear ${sale.buyer_name},` },
    { kind: "paragraph", text: `We are pleased to confirm that the following ${units.length === 1 ? "unit is" : "units are"} allotted to you in ${head.project} against your ${plural(sale.shares, "share")}${sale.category ? ` in the ${sale.category.name} category` : ""}.` },
    { kind: "table", columns: ["Unit", "Category", "Floor", "Size"], widths: [2, 3, 1.5, 1.5], rows: units.map((unit) => [unit.label, unit.category.name, unit.floor ?? "—", unit.sizeSqft ? `${unit.sizeSqft.toLocaleString("en-IN")} sq ft` : "—"]) },
    { kind: "facts", rows: [["Total price", taka(sale.total_amount)], ["Paid so far", taka(sale.collected)], ["Still to pay", taka(sale.receivable)]] },
    ...draws.map((draw): PdfBlock => ({ kind: "note", text: `Allotted by lottery on ${longDate(draw.createdAt)}. Lottery seed ${draw.seed}: with the same seed and entries, the draw gives the same result.` })),
    { kind: "paragraph", text: "Possession will be handed over when the unit is ready and the full price is paid. Please keep this letter with your share agreement." },
    { kind: "signatures", names: ["Authorised signatory"] }
  ];
  return sendPdf(res, `allotment-letter-${sale.buyer_name}`, { title: "Allotment letter", reference: ref("AL", sale.id), date: dhakaToday(), ...head, to: { name: sale.buyer_name, lines: buyerLines(sale) }, blocks });
}));

/** Confirms that a buyer took possession of a unit. */
router.get("/units/:id/possession-letter.pdf", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const scope = scopeOf(requireProjectContext(req)), head = await letterhead(scope);
  const unit = await prisma.landUnit.findFirst({ where: { ...scope, id: String(req.params.id) }, include: { category: { select: { name: true } } } });
  if (!unit) throw notFound("Unit not found");
  if (!unit.saleId || !unit.handedOverOn) throw badRequest("Record the handover of this unit first");
  const sale = await saleFor(scope, unit.saleId), handedOver = unit.handedOverOn.toISOString().slice(0, 10);
  const blocks: PdfBlock[] = [
    { kind: "paragraph", text: `Dear ${sale.buyer_name},` },
    { kind: "paragraph", text: `This letter confirms that possession of ${unit.label} in ${head.project} was handed over to you on ${longDate(handedOver)}.` },
    { kind: "facts", rows: [
      ["Unit", unit.label], ["Category", unit.category.name], ["Floor", unit.floor ?? "—"], ["Size", unit.sizeSqft ? `${unit.sizeSqft.toLocaleString("en-IN")} sq ft` : "—"],
      ["Handed over on", longDate(handedOver)], ["Total price", taka(sale.total_amount)], ["Paid", taka(sale.collected)], ["Still to pay", taka(sale.receivable)]
    ] },
    ...(unit.handoverNote ? [{ kind: "paragraph", text: `Note: ${unit.handoverNote}` } as PdfBlock] : []),
    { kind: "paragraph", text: "From this date the unit's service charges and its care are the owner's, as the shareholders' project decides." },
    { kind: "signatures", names: [`For ${head.project}`, `Received by ${sale.buyer_name}`] }
  ];
  return sendPdf(res, `possession-letter-${unit.label}`, { title: "Possession letter", reference: ref("PL", unit.id), date: handedOver, ...head, to: { name: sale.buyer_name, lines: buyerLines(sale) }, blocks });
}));

/** One investor's statement: what they put in, what came back and their expected profit. Investors get only their own. */
router.get("/investors/:id/statement.pdf", validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth), memberId = String(req.params.id);
  const own = new Set([auth.memberId, ...(auth.memberIds ?? [])].filter(Boolean) as string[]);
  if (!canSeeAllMembers(auth.roles as Role[]) && !own.has(memberId)) throw forbidden("You can open only your own statement");
  const [head, overview, distributions, member, transfers, freeShares] = await Promise.all([
    letterhead(scope), landOverview(scope, { roles: ["owner"], memberId: null }), listDistributions(scope, { roles: ["owner"], memberId: null }),
    prisma.member.findFirst({ where: { ...scope, id: memberId }, select: { id: true, name: true, mobile: true, email: true, address: true } }),
    prisma.landStakeTransfer.findMany({ where: { ...scope, status: "completed", OR: [{ sellerMemberId: memberId }, { buyerMemberId: memberId }] }, include: { seller: { select: { name: true } }, buyer: { select: { name: true } } }, orderBy: { transferredOn: "asc" } }),
    prisma.landShareSale.findMany({ where: { ...scope, status: "active", investorMemberId: memberId }, include: { category: { select: { name: true } }, units: { select: { label: true } } } })
  ]);
  if (!member) throw notFound("Investor not found");
  const row = overview.members.find((item) => item.member_id === memberId);
  const payouts = distributions.flatMap((round) => round.payouts.filter((payout) => payout.member_id === memberId).map((payout) => ({ round, payout })));
  const blocks: PdfBlock[] = [
    { kind: "facts", rows: [
      ["Stake", row ? `${row.ownership_percent}% (${stakeParts(row.shares)})` : "None (no longer an investor)"], ["Paid on investment calls", taka(row?.paid ?? 0)], ["Paid in advance", taka(row?.advance ?? 0)],
      ...(row?.transferred ? [["From stake transfers", `${row.transferred > 0 ? "+" : "−"}${taka(Math.abs(row.transferred))}`] as [string, string]] : []),
      ["Total invested", taka(row?.contributed ?? 0)], ["Share of payouts", `${row?.contribution_percent ?? 0}%`], ["Still due on calls", taka(row?.outstanding ?? 0)],
      ["Paid back so far", taka(row?.received ?? 0)], ["Projected profit", taka(row?.projected_profit ?? 0)], ["Projected total return", taka(row?.projected_return ?? 0)]
    ] },
    { kind: "heading", text: "Payouts received" },
    payouts.length
      ? { kind: "table", columns: ["Date", "Payout round", "Share", "Amount"], widths: [2, 4, 1.2, 2], right: [2, 3], rows: payouts.map(({ round, payout }) => [longDate(round.distributed_on), round.title, `${payout.share_percent}%`, taka(payout.amount)]) }
      : { kind: "paragraph", text: "No payout has been made yet." },
    ...(freeShares.length ? [
      { kind: "heading", text: "Shares taken in own name" } as PdfBlock,
      { kind: "table", columns: ["Date", "Category", "Shares", "Units"], widths: [2, 3, 1.2, 3], right: [2],
        rows: freeShares.map((row) => [longDate(row.saleDate), row.category?.name ?? "Equal shares", String(row.shares), row.units.map((unit) => unit.label).join(", ") || "Not allotted yet"]) } as PdfBlock
    ] : []),
    ...(transfers.length ? [
      { kind: "heading", text: "Stake transfers" } as PdfBlock,
      { kind: "table", columns: ["Date", "From", "To", "Stake parts", "Investment"], widths: [2, 3, 3, 1.2, 2], right: [3, 4],
        rows: transfers.map((t) => [t.transferredOn ? longDate(t.transferredOn) : "—", t.seller.name, t.buyer?.name ?? "—", String(t.shares), taka(t.investedAmount ?? 0)]) } as PdfBlock
    ] : []),
    { kind: "note", text: `Projected figures are estimates: expected sale money and other income, less every cost, shared by amount invested. Project position on ${longDate(dhakaToday())}: ${taka(overview.profit.invested)} invested by all investors, projected profit ${taka(overview.profit.projected_profit)} (${overview.profit.projected_roi_percent}%).` }
  ];
  return sendPdf(res, `investor-statement-${member.name}`, { title: "Investor statement", reference: `ST-${member.id.slice(-6).toUpperCase()}-${dhakaToday().replace(/-/g, "")}`, date: dhakaToday(), ...head, to: { name: member.name, lines: [member.address ?? "", [member.mobile, member.email].filter(Boolean).join(" · ")] }, blocks });
}));

/** A one-document picture of the project for a bank or lender. Team only. */
router.get("/lender-summary.pdf", asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req), scope = scopeOf(auth);
  if (!canSeeAllMembers(auth.roles as Role[])) throw forbidden("The lender summary is for the project team");
  const [head, overview, accounts, documents] = await Promise.all([
    letterhead(scope), landOverview(scope, { roles: ["owner"], memberId: null }),
    prisma.account.findMany({ where: scope, select: { name: true, balance: true }, orderBy: { name: "asc" } }),
    prisma.landDocument.groupBy({ by: ["category"], where: { ...scope, deletedAt: null }, _count: true })
  ]);
  const { summary: s, profit } = overview;
  const blocks: PdfBlock[] = [
    { kind: "paragraph", text: `A summary of ${head.project} from its records on ${longDate(dhakaToday())}, for a bank or lender.` },
    { kind: "facts", rows: [["Land", landLine(head.settings) || head.project], ["Investors", String(overview.members.length)], ["Stages done", `${overview.stages.filter((st) => st.status === "done" || st.status === "skipped").length} of ${overview.stages.length}`]] },
    { kind: "heading", text: "Land price" },
    { kind: "facts", rows: [["Agreed price", taka(s.land_price.agreed)], ["Paid to seller", taka(s.land_price.paid)], ["Still to pay", taka(s.land_price.remaining)]] },
    { kind: "heading", text: "Money in and out" },
    { kind: "facts", rows: [
      ["Investment called", taka(s.contributions.called)], ["Investment paid in", taka(s.contributions.paid)], ["Advance held", taka(s.contributions.advance_held)],
      ["Costs paid", taka(s.money.expenses_paid)], ["Costs waiting", taka(s.money.expenses_pending)], ["Total cost", taka(s.money.total_cost)],
      ["Other income", taka(s.money.other_income)], ["Cash in accounts", taka(s.money.cash_balance)]
    ] },
    { kind: "heading", text: "Share sales" },
    { kind: "facts", rows: [
      ["Shares sold", `${s.share_sale.sold_shares} of ${s.share_sale.total_shares}`], ["Sold value", taka(s.share_sale.sold_value)], ["Collected", taka(s.share_sale.collected)],
      ["Still to collect", taka(s.share_sale.receivable)], ["Expected from all sales", taka(s.money.expected_sale_value)]
    ] },
    { kind: "heading", text: "Expected result" },
    { kind: "facts", rows: [["Projected profit", `${taka(profit.projected_profit)} (${profit.projected_roi_percent}% on investment)`], ["Paid back to investors", taka(profit.distributed)]] },
    { kind: "heading", text: "Stages" },
    { kind: "table", columns: ["Stage", "Status", "Budget", "Spent"], widths: [4, 1.6, 2, 2], right: [2, 3], rows: overview.stages.map((st) => [st.title, STAGE_STATUS_LABEL[st.status as keyof typeof STAGE_STATUS_LABEL] ?? st.status, taka(st.budget), taka(st.spent)]) },
    { kind: "heading", text: "Accounts" },
    { kind: "table", columns: ["Account", "Balance"], widths: [4, 2], right: [1], rows: accounts.map((account) => [account.name, taka(account.balance)]) },
    { kind: "paragraph", text: `Documents on file: ${documents.reduce((n, row) => n + row._count, 0)} (${documents.map((row) => `${row.category.replace(/_/g, " ")} ${row._count}`).join(", ") || "none"}).` },
    { kind: "note", text: "Figures come straight from the project's ledger in Fund Nesta. Projected figures are estimates. The project can share its ledger and documents on request." },
    { kind: "signatures", names: [`For ${head.project}`] }
  ];
  return sendPdf(res, `lender-summary-${head.project}`, { title: "Project summary for lenders", reference: `LS-${dhakaToday().replace(/-/g, "")}`, date: dhakaToday(), ...head, blocks });
}));

export { router as landLettersRouter };
