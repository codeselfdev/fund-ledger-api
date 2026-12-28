import { tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { guardiansForSave, memberGuardiansSchema, optionalMemberMobile } from "./member-contact.js";
import { assertPersonCapacity } from "../../core/subscription/quota.service.js";
import { Router } from "express";
import { z } from "zod";
import multer from "multer";
import { MemberStatus, Prisma } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, forbidden, notFound, serviceUnavailable } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireProject, requireRoles } from "../../core/security/auth.middleware.js";
import { isSelfOrRole, requireProjectContext } from "../../core/security/auth.context.js";
import { hasAnyRole, STAFF_ROLES } from "../../core/security/roles.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams, validateQuery } from "../../core/validation/validate.js";
import { writeAudit } from "../../core/audit/audit.service.js";
import { issueOtp } from "../auth/auth.service.js";
import { describeMailFailure } from "../../core/mail/mailer.service.js";
import {
  PROJECT_SIGN_IN_OPTIONS,
  buildProjectInvitationLink,
  buildProjectInvitationSummary,
  resolveAppDownloadLink,
  sendProjectInvitationEmail,
  invitationWording
} from "../../core/invitations/project-invitation.service.js";
import {
  assertMemberCanExit,
  assertNoActiveManagementRoles,
  calculateDueBalance,
  getMemberSettlement,
  settleMemberBalance
} from "./member-settlement.service.js";

import { fundImportRouter } from "./fund-import.routes.js";
import { finalizeDepositConfirmation } from "../deposits/deposits.routes.js";
import { dhakaToday, isCalendarDate } from "../expenses/expense-input.js";
const router = Router();
router.use("/import-fund", fundImportRouter);
router.get("/mine/records", requireProject, requireRoles("member"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  return ok(res, await prisma.member.findMany({ where: { tenantId: auth.tenantId, projectId: auth.projectId, userId: auth.userId, status: "active" }, select: { id: true, mid: true, name: true, mobile: true, shares: true }, orderBy: { createdAt: "asc" } }));
}));
const importUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }
});
const PREVIOUS_INSTALLMENT_SCHEDULE_NAME = "Previous installment";
/**
 * Money members put in before the project used Fund Nesta goes into one call of its own, so it counts as paid
 * investment (for stakes, statements and profit shares) without touching any account balance.
 */
export enum OpeningContribution {
  LandCall = "Initial opening investment",
  FundCall = "Opening payments",
  Reference = "Paid before joining Fund Nesta",
}

/** A member ID such as 12 or 3(ii): the code the organization already uses for this shareholder. */
const memberMidSchema = z.preprocess((value) => typeof value === "string" && !value.trim() ? null : value, z.string().trim().min(1).max(100).nullable().optional());

const memberBodySchema = z.object({
  name: z.string().min(2),
  mobile: optionalMemberMobile,
  mid: memberMidSchema,
  shares: z.number().int().positive(),
  address: z.string().optional(),
  email: z.string().email().optional(),
  previous_due_amount: z.number().int().min(0).optional(),
  guardians: memberGuardiansSchema.optional(),
  /** What the member has already put in. Recorded as paid in the opening call; balances do not change. */
  invested_amount: z.number().int().min(0).max(2_000_000_000).optional(),
  invested_on: z.string().refine(isCalendarDate, "Use a valid YYYY-MM-DD date").refine(value => value <= dhakaToday(), "The date cannot be in the future").optional(),
});

const memberUpdateSchema = z.object({
  name: z.string().min(2).optional(),
  mobile: optionalMemberMobile,
  mid: memberMidSchema,
  shares: z.number().int().positive().optional(),
  address: z.string().nullable().optional(),
  email: z.string().email().nullable().optional(),
  status: z.nativeEnum(MemberStatus).optional(),
  guardians: memberGuardiansSchema.optional()
});

/** Throws when another member of this project already uses the member ID. */
async function assertMidFree(scope: { tenantId: string; projectId: string }, mid: string | null | undefined, exceptId?: string) {
  if (!mid) return;
  const taken = await prisma.member.findFirst({ where: { tenantId: scope.tenantId, projectId: scope.projectId, mid: { equals: mid, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
  if (taken) throw conflict("Another member already uses this member ID");
}

const memberQuerySchema = z.object({
  status: z.nativeEnum(MemberStatus).optional(),
  search: z.string().optional()
});

const memberSettlementSchema = z.object({
  reason: z.string().min(3).max(500),
  apply_advance_to_dues: z.boolean().default(true),
  write_off_remaining_dues: z.boolean().default(false),
  refund_remaining_advance: z.boolean().default(false)
}).refine((value) =>
  value.apply_advance_to_dues || value.write_off_remaining_dues || value.refund_remaining_advance, {
  message: "Select at least one settlement action"
});

const memberRemovalSchema = z.object({
  reason: z.string().min(3).max(500)
});

const transferTargetSchema = z.object({
  name: z.string().min(2).max(120),
  mobile: z.string().min(6).max(32),
  email: z.string().email().optional(),
  address: z.string().optional()
});

const memberTransferSchema = z.object({
  target_member_id: z.string().min(1).optional(),
  new_member: transferTargetSchema.optional(),
  reason: z.string().min(3).max(500)
}).refine((value) => Boolean(value.target_member_id) !== Boolean(value.new_member), {
  message: "Provide either target_member_id or new_member"
});

const memberImportRowSchema = z.object({
  name: z.string().min(2),
  mobile: z.string().min(6),
  shares: z.number().int().positive(),
  address: z.string().optional(),
  email: z.string().email().optional(),
  previous_due_amount: z.number().int().min(0).default(0)
});

type MemberImportRow = z.infer<typeof memberImportRowSchema>;

async function assertShareCap(input: {
  tenantId: string;
  projectId: string;
  shares: number;
  excludeMemberId?: string;
}) {
  const project = await prisma.project.findFirstOrThrow({
    where: { id: input.projectId, tenantId: input.tenantId }
  });
  const aggregate = await prisma.member.aggregate({
    where: {
      tenantId: input.tenantId,
      projectId: input.projectId,
      status: "active",
      ...(input.excludeMemberId ? { id: { not: input.excludeMemberId } } : {})
    },
    _sum: { shares: true }
  });

  const total = (aggregate._sum.shares ?? 0) + input.shares;
  if (total > project.totalShares) {
    throw badRequest("Total member shares exceed project share cap", {
      total_shares: project.totalShares,
      requested_total: total
    });
  }

  return project;
}

function parseCsvLine(line: string) {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === "\"") {
      if (inQuotes && line[i + 1] === "\"") {
        current += "\"";
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (char === "," && !inQuotes) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function parseMemberImportCsv(content: string): MemberImportRow[] {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!normalized) throw badRequest("CSV file is empty");

  const lines = normalized.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length < 2) throw badRequest("CSV must include header and at least one data row");

  const headers = parseCsvLine(lines[0]).map((header, idx) => (idx === 0 ? header.replace(/^\ufeff/, "") : header).toLowerCase());
  const headerIndexes = new Map(headers.map((header, idx) => [header, idx]));
  for (const requiredHeader of ["name", "mobile", "shares"]) {
    if (!headerIndexes.has(requiredHeader)) {
      throw badRequest(`CSV missing required column: ${requiredHeader}`);
    }
  }

  const rows: MemberImportRow[] = [];
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const rowNumber = lineIndex + 1;
    const cells = parseCsvLine(lines[lineIndex]);
    const read = (header: string) => {
      const index = headerIndexes.get(header);
      if (index === undefined) return "";
      return (cells[index] ?? "").trim();
    };

    const sharesRaw = read("shares");
    const previousDueRaw = read("previous_due_amount");
    const shares = Number(sharesRaw);
    const previousDue = previousDueRaw === "" ? 0 : Number(previousDueRaw);

    const candidate = {
      name: read("name"),
      mobile: read("mobile"),
      shares,
      address: read("address") || undefined,
      email: read("email") || undefined,
      previous_due_amount: previousDue
    };

    if (!Number.isFinite(shares)) {
      throw badRequest(`Invalid shares value at CSV row ${rowNumber}`);
    }
    if (!Number.isFinite(previousDue)) {
      throw badRequest(`Invalid previous_due_amount at CSV row ${rowNumber}`);
    }

    const parsed = memberImportRowSchema.safeParse(candidate);
    if (!parsed.success) {
      const fields = parsed.error.issues.reduce<Record<string, string>>((acc, issue) => {
        acc[issue.path.join(".") || "value"] = issue.message;
        return acc;
      }, {});
      throw badRequest(`Invalid CSV row ${rowNumber}`, fields);
    }

    rows.push(parsed.data);
  }

  return rows;
}

async function ensurePreviousInstallmentSchedule(tx: Prisma.TransactionClient, input: {
  tenantId: string;
  projectId: string;
  createdById: string;
}) {
  const existing = await tx.schedule.findFirst({
    where: {
      tenantId: input.tenantId,
      projectId: input.projectId,
      purpose: "previous_installment"
    },
    orderBy: { createdAt: "asc" }
  });
  if (existing) return existing;

  return tx.schedule.create({
    data: {
      tenantId: input.tenantId,
      projectId: input.projectId,
      name: PREVIOUS_INSTALLMENT_SCHEDULE_NAME,
      totalAmount: 0,
      dueDate: new Date(),
      status: "active",
      purpose: "previous_installment",
      createdById: input.createdById
    }
  });
}

/** The project's opening call, created the first time a member's earlier money is recorded. */
async function ensureOpeningContributionSchedule(tx: Prisma.TransactionClient, input: { tenantId: string; projectId: string; createdById: string; name: string; dueDate: Date }) {
  const existing = await tx.schedule.findFirst({
    where: { tenantId: input.tenantId, projectId: input.projectId, purpose: "contribution", recurringScheduleId: null, name: input.name },
    orderBy: { createdAt: "asc" }
  });
  if (existing) return existing;
  return tx.schedule.create({ data: { tenantId: input.tenantId, projectId: input.projectId, name: input.name, totalAmount: 0,
    dueDate: input.dueDate, status: "active", purpose: "contribution", createdById: input.createdById } });
}

/**
 * Records what a new member already put in as a confirmed, paid due in the opening call. It is history from before
 * the opening balance: it settles the due and issues a receipt on its own date, and moves no account balance.
 */
async function recordOpeningContribution(tx: Prisma.TransactionClient, input: {
  auth: { tenantId: string; projectId: string; userId: string }; memberId: string; amount: number; on: string; land: boolean;
}) {
  const scope = { tenantId: input.auth.tenantId, projectId: input.auth.projectId };
  // A receipt names an account even when no money moves; the project's main account is used.
  const account = await tx.account.findFirst({ where: scope, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }] });
  if (!account) throw badRequest("Add the project's bank or cash account first, then record what this member has already put in.");
  const at = new Date(`${input.on}T06:00:00Z`);
  const schedule = await ensureOpeningContributionSchedule(tx, { ...scope, createdById: input.auth.userId, name: input.land ? OpeningContribution.LandCall : OpeningContribution.FundCall, dueDate: at });
  const due = await tx.due.create({ data: { ...scope, scheduleId: schedule.id, memberId: input.memberId, amount: input.amount, dueDate: at, status: "due" } });
  await tx.schedule.update({ where: { id: schedule.id }, data: { totalAmount: { increment: input.amount } } });
  const deposit = await tx.deposit.create({ data: { ...scope, scheduleId: schedule.id, memberId: input.memberId, accountId: account.id, amount: input.amount,
    method: account.type === "cash" ? "cash" : "bank", reference: OpeningContribution.Reference, allocate: "principal_first", status: "pending_approver", approvalRoute: "admin",
    submittedById: input.auth.userId, createdAt: at } });
  await tx.depositAllocation.create({ data: { ...scope, depositId: deposit.id, dueId: due.id, scheduleId: schedule.id } });
  const finalized = await finalizeDepositConfirmation({ auth: input.auth, depositId: deposit.id, before: deposit, beforeOpeningBalance: true }, tx);
  return { schedule_id: schedule.id, schedule_name: schedule.name, amount: input.amount, receipt_no: finalized.receiptNo, deposit_id: deposit.id };
}

router.get("/", requireProject, requireRoles("owner", "staff", "member"), validateQuery(memberQuerySchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const query = req.query as z.infer<typeof memberQuerySchema>;
  const directoryOnly = !hasAnyRole(auth.roles, ["owner", "staff"]);
  const members = await prisma.member.findMany({
    where: {
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      status: directoryOnly ? "active" : query.status ?? "active",
      ...(query.search ? {
        OR: [
          { name: { contains: query.search, mode: "insensitive" } },
          { mobile: { contains: query.search } },
          { mid: { contains: query.search, mode: "insensitive" } }
        ]
      } : {})
    },
    orderBy: { createdAt: "desc" }
  });

  const dueTotals = await prisma.due.groupBy({
    by: ["memberId"],
    where: {
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      memberId: { in: members.map((member) => member.id) }
    },
    _sum: {
      amount: true,
      paidAmount: true,
      waivedAmount: true,
      penaltyDue: true,
      penaltyPaid: true
    }
  });

  const dueByMember = new Map(dueTotals.map((item) => {
    const totalDue = (item._sum.amount ?? 0) + (item._sum.penaltyDue ?? 0) - (item._sum.waivedAmount ?? 0);
    const totalPaid = (item._sum.paidAmount ?? 0) + (item._sum.penaltyPaid ?? 0);
    return [item.memberId, Math.max(0, totalDue - totalPaid)];
  }));

  return ok(res, members.map((member) => ({
    ...(directoryOnly ? {
      id: member.id,
      tenantId: member.tenantId,
      projectId: member.projectId,
      userId: null,
      name: member.name,
      mobile: member.mobile,
      email: null,
      address: null,
      shares: member.shares,
      status: member.status,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      profile: member.profile && typeof member.profile === "object" && !Array.isArray(member.profile)
        ? { photo_file_id: member.profile.photo_file_id } : null
    } : member),
    due_amount: dueByMember.get(member.id) ?? 0
  })));
}));

router.get("/due-overview", requireProject, requireRoles("owner", "staff"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const [currentSchedule, dues] = await Promise.all([
    prisma.schedule.findFirst({
      where: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        purpose: "contribution"
      },
      orderBy: [
        { dueDate: "desc" },
        { createdAt: "desc" }
      ],
      select: { id: true, name: true, dueDate: true }
    }),
    prisma.due.findMany({
      where: { tenantId: auth.tenantId, projectId: auth.projectId },
      select: {
        scheduleId: true,
        amount: true,
        paidAmount: true,
        waivedAmount: true,
        penaltyDue: true,
        penaltyPaid: true,
        member: {
          select: {
            id: true,
            mid: true,
            name: true,
            mobile: true,
            shares: true,
            status: true
          }
        }
      }
    })
  ]);

  const memberBalances = new Map<string, {
    member_id: string;
    mid: string | null;
    name: string;
    mobile: string | null;
    shares: number;
    status: MemberStatus;
    current_schedule_due: number;
    before_current_schedule_due: number;
    total_due: number;
  }>();

  for (const due of dues) {
    const outstanding = calculateDueBalance(due).total;
    if (outstanding === 0) continue;
    const balance = memberBalances.get(due.member.id) ?? {
      member_id: due.member.id,
      mid: due.member.mid,
      name: due.member.name,
      mobile: due.member.mobile,
      shares: due.member.shares,
      status: due.member.status,
      current_schedule_due: 0,
      before_current_schedule_due: 0,
      total_due: 0
    };

    if (due.scheduleId === currentSchedule?.id) {
      balance.current_schedule_due += outstanding;
    } else {
      balance.before_current_schedule_due += outstanding;
    }
    balance.total_due += outstanding;
    memberBalances.set(due.member.id, balance);
  }

  const members = Array.from(memberBalances.values()).sort((a, b) =>
    b.total_due - a.total_due || a.name.localeCompare(b.name)
  );
  const amounts = members.reduce((totals, member) => ({
    current_schedule_due: totals.current_schedule_due + member.current_schedule_due,
    before_current_schedule_due: totals.before_current_schedule_due + member.before_current_schedule_due,
    total_due: totals.total_due + member.total_due
  }), {
    current_schedule_due: 0,
    before_current_schedule_due: 0,
    total_due: 0
  });

  return ok(res, {
    current_schedule: currentSchedule ? {
      id: currentSchedule.id,
      name: currentSchedule.name,
      due_date: currentSchedule.dueDate
    } : null,
    amounts,
    member_count: members.length,
    members
  });
}));

router.get("/import/csv-format", requireProject, requireRoles("owner", "accountant", "admin"), asyncHandler(async (_req, res) => {
  const csv = [
    "name,mobile,shares,address,email,previous_due_amount",
    "Rahim Uddin,+8801711000001,2,Road 12 House 3,rahim@example.com,15000"
  ].join("\n");

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", "attachment; filename=\"member-import-format.csv\"");
  return res.status(200).send(csv);
}));

router.post("/import", requireProject, requireRoles("owner", "accountant", "admin"), importUpload.single("file"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  if (!req.file) throw badRequest("CSV file is required (form-data field name: file)");

  const rows = parseMemberImportCsv(req.file.buffer.toString("utf8"));
  if (rows.length === 0) throw badRequest("CSV file has no valid member rows");

  const seenMobiles = new Set<string>();
  for (const row of rows) {
    const mobileKey = row.mobile.trim();
    if (seenMobiles.has(mobileKey)) {
      throw badRequest("CSV contains duplicate mobile numbers", { mobile: mobileKey });
    }
    seenMobiles.add(mobileKey);
  }

  const [project, existingMembers, existingActiveShares] = await Promise.all([
    prisma.project.findFirstOrThrow({ where: { id: auth.projectId, tenantId: auth.tenantId } }),
    prisma.member.findMany({
      where: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        mobile: { in: rows.map((row) => row.mobile) }
      },
      select: { id: true, mobile: true, status: true, shares: true }
    }),
    prisma.member.aggregate({
      where: { tenantId: auth.tenantId, projectId: auth.projectId, status: "active" },
      _sum: { shares: true }
    })
  ]);

  const existingByMobile = new Map(existingMembers.map((member) => [member.mobile, member]));
  if (existingByMobile.size !== existingMembers.length) throw badRequest("This fund has separate share records using the same mobile. Edit those records by MID; the basic member importer cannot identify them by mobile alone.");
  const replacedActiveShares = existingMembers
    .filter((member) => member.status === "active")
    .reduce((sum, member) => sum + member.shares, 0);
  const importingShares = rows.reduce((sum, row) => sum + row.shares, 0);
  const requestedTotalShares = (existingActiveShares._sum.shares ?? 0) - replacedActiveShares + importingShares;
  if (requestedTotalShares > project.totalShares) {
    throw badRequest("Total member shares exceed project share cap", {
      total_shares: project.totalShares,
      requested_total: requestedTotalShares
    });
  }

  const result = await prisma.$transaction(async (tx) => {
    const createdMembers: string[] = [];
    const reactivatedMembers: string[] = [];
    const updatedMembers: string[] = [];
    const invitationCandidates: Array<{
      memberId: string;
      name: string;
      mobile: string;
      email: string;
    }> = [];
    let previousInstallmentSchedule: { id: string; dueDate: Date } | null = null;
    let previousDueTotal = 0;
    let ignoredPreviousDueCount = 0;

    for (const row of rows) {
      const existingMember = existingByMobile.get(row.mobile);
      if (existingMember?.status === "inactive") {
        await assertMemberCanExit(auth.tenantId, auth.projectId, existingMember.id, tx);
      }

      const user = await tenantAccounts(tx).upsert({
        where: {
          tenantId_mobile: {
            tenantId: auth.tenantId,
            mobile: row.mobile
          }
        },
        update: {
          name: row.name,
          email: row.email,
          isActive: true
        },
        create: {
          tenantId: auth.tenantId,
          name: row.name,
          mobile: row.mobile,
          email: row.email
        }
      });

      const member = existingMember
        ? await tx.member.update({
            where: { id: existingMember.id },
            data: {
              userId: user.id,
              name: row.name,
              email: row.email,
              address: row.address,
              shares: row.shares,
              status: "active"
            }
          })
        : await tx.member.create({
            data: {
              tenantId: auth.tenantId,
              projectId: auth.projectId,
              userId: user.id,
              name: row.name,
              mobile: row.mobile,
              email: row.email,
              address: row.address,
              shares: row.shares
            }
          });
      if (!existingMember) createdMembers.push(member.id);
      else if (existingMember.status === "inactive") reactivatedMembers.push(member.id);
      else updatedMembers.push(member.id);

      if ((!existingMember || existingMember.status === "inactive") && member.email) {
        invitationCandidates.push({
          memberId: member.id,
          name: member.name,
          mobile: member.mobile ?? row.mobile,
          email: member.email
        });
      }

      await tx.projectMembership.upsert({
        where: {
          projectId_userId_role: {
            projectId: auth.projectId,
            userId: user.id,
            role: "member"
          }
        },
        update: { memberId: member.id, isActive: true },
        create: {
          tenantId: auth.tenantId,
          projectId: auth.projectId,
          userId: user.id,
          memberId: member.id,
          role: "member"
        }
      });

      if (row.previous_due_amount > 0 && !existingMember) {
        if (!previousInstallmentSchedule) {
          const schedule = await ensurePreviousInstallmentSchedule(tx, {
            tenantId: auth.tenantId,
            projectId: auth.projectId,
            createdById: auth.userId
          });
          previousInstallmentSchedule = { id: schedule.id, dueDate: schedule.dueDate };
        }

        await tx.due.create({
          data: {
            tenantId: auth.tenantId,
            projectId: auth.projectId,
            scheduleId: previousInstallmentSchedule.id,
            memberId: member.id,
            amount: row.previous_due_amount,
            dueDate: previousInstallmentSchedule.dueDate,
            status: previousInstallmentSchedule.dueDate.getTime() > Date.now() ? "upcoming" : "due"
          }
        });
        previousDueTotal += row.previous_due_amount;
      } else if (row.previous_due_amount > 0) {
        ignoredPreviousDueCount += 1;
      }
    }

    if (previousInstallmentSchedule && previousDueTotal > 0) {
      await tx.schedule.update({
        where: { id: previousInstallmentSchedule.id },
        data: { totalAmount: { increment: previousDueTotal } }
      });
    }

    return {
      summary: {
        imported_count: rows.length,
        created_count: createdMembers.length,
        reactivated_count: reactivatedMembers.length,
        updated_count: updatedMembers.length,
        created_member_ids: createdMembers,
        reactivated_member_ids: reactivatedMembers,
        updated_member_ids: updatedMembers,
        previous_due_total: previousDueTotal,
        previous_due_ignored_count: ignoredPreviousDueCount,
        schedule_name: previousInstallmentSchedule ? PREVIOUS_INSTALLMENT_SCHEDULE_NAME : null
      },
      invitationCandidates
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  let invitationEmailsSent = 0;
  let invitationEmailsFailed = 0;
  for (const candidate of result.invitationCandidates) {
    const invitationLink = buildProjectInvitationLink(req, {
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      role: "member",
      mobile: candidate.mobile,
      email: candidate.email,
      memberId: candidate.memberId
    });
    try {
      const sent = await sendProjectInvitationEmail({
        to: candidate.email,
        inviteeName: candidate.name,
        projectName: project.name,
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        role: "member",
        ...invitationWording(project.projectType, "member"),
        mobile: candidate.mobile,
        email: candidate.email,
        memberId: candidate.memberId,
        invitationLink,
        appDownloadLink: resolveAppDownloadLink(invitationLink)
      });
      if (sent) invitationEmailsSent += 1;
      else invitationEmailsFailed += 1;
    } catch (error) {
      invitationEmailsFailed += 1;
      console.error("[mailer] failed to send member import invitation email", error);
    }
  }

  const responseSummary = {
    ...result.summary,
    invitation_emails_sent: invitationEmailsSent,
    invitation_emails_failed: invitationEmailsFailed
  };

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "member.bulk_imported",
    entityType: "member_import",
    entityId: auth.projectId,
    after: responseSummary
  });

  return created(res, responseSummary);
}));

router.get("/:id/settlement", requireProject, requireRoles("any"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  if (!isSelfOrRole(auth, id, [...STAFF_ROLES, "owner"])) throw forbidden();
  return ok(res, await getMemberSettlement(auth.tenantId, auth.projectId, id));
}));

router.post("/:id/invitation/resend", requireProject, requireRoles("owner", "accountant", "admin"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const member = await prisma.member.findFirst({
    where: { id, tenantId: auth.tenantId, projectId: auth.projectId },
    include: { project: { select: { name: true } } }
  });
  if (!member) throw notFound("Member not found");
  if (!member.email) throw badRequest("Member email is required to send an invitation");
  // Sign-in is by mobile: a member reached through a guardian has no login to invite.
  if (!member.mobile) throw badRequest("Add the member's own mobile number before sending an invitation");
  const mobile = member.mobile;

  const otp = await issueOtp(mobile, member.email);
  const invitationLink = buildProjectInvitationLink(req, {
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    role: "member",
    mobile,
    email: member.email,
    memberId: member.id
  });
  const appDownloadLink = resolveAppDownloadLink(invitationLink);

  let sent = false;
  let deliveryError: ReturnType<typeof describeMailFailure> | undefined;
  try {
    sent = await sendProjectInvitationEmail({
      to: member.email,
      inviteeName: member.name,
      projectName: member.project.name,
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      role: "member",
      mobile: member.mobile,
      email: member.email,
      memberId: member.id,
      invitationLink,
      appDownloadLink,
      otpEmailed: otp.emailed
    });
    if (!sent) deliveryError = describeMailFailure();
  } catch (error) {
    deliveryError = describeMailFailure(error);
    console.error("[mailer] failed to resend member invitation email", error);
  }

  const delivery = {
    sent,
    to: member.email,
    ...(deliveryError ? { error: deliveryError } : {})
  };
  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: sent ? "member.invitation_resent" : "member.invitation_email_failed",
    entityType: "member",
    entityId: member.id,
    after: { delivery }
  });

  if (!sent) {
    throw serviceUnavailable("Member invitation email could not be sent", delivery);
  }

  return ok(res, {
    member_id: member.id,
    invitation_link: invitationLink,
    app_download_link: appDownloadLink,
    invitation_email: delivery,
    sign_in_options: PROJECT_SIGN_IN_OPTIONS
  });
}));

router.get("/:id", requireProject, requireRoles("any"), validateParams(idParamSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  if (!isSelfOrRole(auth, id, [...STAFF_ROLES, "owner"])) throw forbidden();

  const member = await prisma.member.findFirst({
    where: { id, tenantId: auth.tenantId, projectId: auth.projectId },
    include: {
      dues: {
        select: {
          amount: true,
          paidAmount: true,
          waivedAmount: true,
          penaltyDue: true,
          penaltyPaid: true,
          status: true
        }
      }
    }
  });
  if (!member) throw notFound("Member not found");

  const summary = member.dues.reduce((totals, due) => {
    totals.payable += due.amount + due.penaltyDue;
    totals.paid += due.paidAmount + due.penaltyPaid;
    totals.waived += due.waivedAmount;
    totals.outstanding += calculateDueBalance(due).total;
    return totals;
  }, { payable: 0, paid: 0, waived: 0, outstanding: 0 });

  return ok(res, { ...member, contribution_summary: summary });
}));

router.post("/", requireProject, requireRoles("owner", "accountant", "admin"), validateBody(memberBodySchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const body = memberBodySchema.parse(req.body);
  const mobile = body.mobile ?? null;
  const invested = body.invested_amount ?? 0;
  // Like any payment from before the opening balance, only an owner or admin records it.
  if (invested > 0 && !auth.roles.some(role => role === "owner" || role === "admin")) throw forbidden("Only an owner or admin can record what a member has already put in.");
  await assertPersonCapacity(auth.tenantId, { mobile: mobile ?? undefined, email: body.email });
  await assertMidFree(auth, body.mid);
  const project = await assertShareCap({ tenantId: auth.tenantId, projectId: auth.projectId, shares: body.shares });

  const result = await prisma.$transaction(async (tx) => {
    // A member without their own mobile has no login: they are reached through a guardian.
    const user = mobile ? await tenantAccounts(tx).upsert({
      where: {
        tenantId_mobile: {
          tenantId: auth.tenantId,
          mobile
        }
      },
      update: {
        name: body.name,
        email: body.email
      },
      create: {
        tenantId: auth.tenantId,
        name: body.name,
        mobile,
        email: body.email
      }
    }) : null;

    const member = await tx.member.create({
      data: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        userId: user?.id ?? null,
        mid: body.mid ?? null,
        name: body.name,
        mobile,
        email: body.email,
        address: body.address,
        shares: body.shares,
        guardians: guardiansForSave(body.guardians) ?? []
      }
    });

    if (user) await tx.projectMembership.upsert({
      where: {
        projectId_userId_role: {
          projectId: auth.projectId,
          userId: user.id,
          role: "member"
        }
      },
      update: { memberId: member.id, isActive: true },
      create: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        userId: user.id,
        memberId: member.id,
        role: "member"
      }
    });

    let previousDueScheduleId: string | null = null;
    const previousDueAmount = body.previous_due_amount ?? 0;
    if (previousDueAmount > 0) {
      const schedule = await ensurePreviousInstallmentSchedule(tx, {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        createdById: auth.userId
      });

      await tx.due.create({
        data: {
          tenantId: auth.tenantId,
          projectId: auth.projectId,
          scheduleId: schedule.id,
          memberId: member.id,
          amount: previousDueAmount,
          dueDate: schedule.dueDate,
          status: schedule.dueDate.getTime() > Date.now() ? "upcoming" : "due"
        }
      });

      await tx.schedule.update({
        where: { id: schedule.id },
        data: { totalAmount: { increment: previousDueAmount } }
      });
      previousDueScheduleId = schedule.id;
    }

    const openingContribution = invested > 0 ? await recordOpeningContribution(tx, { auth, memberId: member.id, amount: invested, on: body.invested_on ?? dhakaToday(),
      land: project.projectType === "land_development" }) : null;

    return { user, member, previousDueAmount, previousDueScheduleId, openingContribution };
  }, { timeout: invested > 0 ? 20000 : 5000 });
  // The sign-in code uses its own connection, so it is issued once the member is saved, never inside the transaction.
  const otp = result.member.mobile ? await issueOtp(result.member.mobile, result.member.email).catch((error: unknown) => {
    console.error("[members] sign-in code not issued for a new member", error);
    return { emailed: false };
  }) : { emailed: false };

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "member.created",
    entityType: "member",
    entityId: result.member.id,
    after: result
  });

  const login = result.user;
  const memberLink = login ? buildProjectInvitationLink(req, {
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    role: "member",
    mobile: login.mobile,
    email: login.email,
    memberId: result.member.id
  }) : null;
  const appDownloadLink = memberLink ? resolveAppDownloadLink(memberLink) : null;
  const wording = invitationWording(project.projectType, "member");
  let invitationEmailSent = false;
  if (login && memberLink && appDownloadLink && login.email) {
    try {
      invitationEmailSent = await sendProjectInvitationEmail({
        to: login.email,
        inviteeName: login.name,
        projectName: project.name,
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        role: "member",
        ...wording,
        mobile: login.mobile,
        email: login.email,
        memberId: result.member.id,
        invitationLink: memberLink,
        appDownloadLink,
        otpEmailed: otp.emailed
      });
    } catch (error) {
      console.error("[mailer] failed to send member invitation email", error);
    }
  }

  return created(res, {
    ...result.member,
    previous_due_amount: result.previousDueAmount,
    previous_due_schedule_id: result.previousDueScheduleId,
    opening_contribution: result.openingContribution,
    otp: {
      sent: !!login,
      emailed: otp.emailed
    },
    memberLink,
    member_link: memberLink,
    appDownloadLink,
    app_download_link: appDownloadLink,
    invitationEmail: {
      sent: invitationEmailSent,
      to: login?.email ?? null
    },
    signInOptions: PROJECT_SIGN_IN_OPTIONS,
    onboardingSummary: buildProjectInvitationSummary({
      inviteeName: result.member.name,
      projectName: project.name,
      role: "member",
      roleLabel: wording.roleLabel
    })
  });
}));

router.post("/:id/settle", requireProject, requireRoles("accountant", "admin"), validateParams(idParamSchema), validateBody(memberSettlementSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const body = req.body as z.infer<typeof memberSettlementSchema>;
  const before = await getMemberSettlement(auth.tenantId, auth.projectId, id);

  const adjustment = await settleMemberBalance({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    memberId: id,
    actorUserId: auth.userId,
    reason: body.reason,
    applyAdvanceToDues: body.apply_advance_to_dues,
    writeOffRemainingDues: body.write_off_remaining_dues,
    refundRemainingAdvance: body.refund_remaining_advance
  });

  const after = await getMemberSettlement(auth.tenantId, auth.projectId, id);
  const summary = {
    applied_advance: adjustment.applied_advance,
    written_off_principal: adjustment.written_off_principal,
    written_off_penalty: adjustment.written_off_penalty,
    refunded_advance: adjustment.refunded_advance,
    advance_applications: adjustment.advance_applications,
    write_offs: adjustment.write_offs,
    refunds: adjustment.refunds,
    reason: body.reason
  };
  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "member.balance_settled",
    entityType: "member",
    entityId: id,
    before,
    after: { settlement: after, adjustment: summary }
  });

  return ok(res, { adjustment: summary, settlement: after });
}));

router.post("/:id/remove", requireProject, requireRoles("owner", "admin"), validateParams(idParamSchema), validateBody(memberRemovalSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const body = req.body as z.infer<typeof memberRemovalSchema>;
  const result = await prisma.$transaction(async (tx) => {
    const before = await tx.member.findFirst({
      where: { id, tenantId: auth.tenantId, projectId: auth.projectId }
    });
    if (!before) throw notFound("Member not found");
    if (before.status === "inactive") throw badRequest("Member is already inactive");

    const settlement = await assertMemberCanExit(auth.tenantId, auth.projectId, id, tx);
    await assertNoActiveManagementRoles(auth.tenantId, auth.projectId, id, tx);

    const member = await tx.member.update({
      where: { id },
      data: { status: "inactive", shares: 0 }
    });
    await tx.projectMembership.updateMany({
      where: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        memberId: id,
        role: "member"
      },
      data: { isActive: false }
    });
    return { before, member, settlement };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "member.removed",
    entityType: "member",
    entityId: id,
    before: result.before,
    after: { member: result.member, reason: body.reason, settlement: result.settlement }
  });

  return ok(res, { member: result.member, settlement: result.settlement, reason: body.reason });
}));

router.post("/:id/transfer", requireProject, requireRoles("owner", "admin"), validateParams(idParamSchema), validateBody(memberTransferSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const body = req.body as z.infer<typeof memberTransferSchema>;
  if (body.target_member_id === id) throw badRequest("Source and target member must differ");

  const project = await prisma.project.findFirstOrThrow({
    where: { id: auth.projectId, tenantId: auth.tenantId }
  });
  const result = await prisma.$transaction(async (tx) => {
    const source = await tx.member.findFirst({
      where: { id, tenantId: auth.tenantId, projectId: auth.projectId }
    });
    if (!source) throw notFound("Member not found");
    if (source.status !== "active") throw badRequest("Only an active member can be transferred");

    const settlement = await assertMemberCanExit(auth.tenantId, auth.projectId, id, tx);
    await assertNoActiveManagementRoles(auth.tenantId, auth.projectId, id, tx);

    const existingTarget = body.target_member_id
      ? await tx.member.findFirst({
          where: { id: body.target_member_id, tenantId: auth.tenantId, projectId: auth.projectId }
        })
      : await tx.member.findFirst({
          where: { tenantId: auth.tenantId, projectId: auth.projectId, mobile: body.new_member!.mobile }
        });
    if (body.target_member_id && !existingTarget) throw notFound("Target member not found");
    if (existingTarget?.id === id) throw badRequest("Source and target member must differ");
    if (existingTarget?.status === "inactive") {
      await assertMemberCanExit(auth.tenantId, auth.projectId, existingTarget.id, tx);
      await assertNoActiveManagementRoles(auth.tenantId, auth.projectId, existingTarget.id, tx);
    }

    const identity = body.new_member ?? {
      name: existingTarget!.name,
      mobile: existingTarget!.mobile,
      email: existingTarget!.email ?? undefined,
      address: existingTarget!.address ?? undefined
    };
    let user = existingTarget?.userId
      ? await tenantAccounts(tx).findFirst({ where: { id: existingTarget.userId, tenantId: auth.tenantId } })
      : await tenantAccounts(tx).findFirst({ where: { tenantId: auth.tenantId, mobile: identity.mobile } });
    const userCreated = !user;
    if (!user) {
      user = await tenantAccounts(tx).create({
        data: {
          tenantId: auth.tenantId,
          name: identity.name,
          mobile: identity.mobile,
          email: identity.email
        }
      });
    } else {
      user = await tenantAccounts(tx).update({
        where: { id: user.id },
        data: {
          name: identity.name,
          ...(identity.email ? { email: identity.email } : {})
        }
      });
    }
    if (source.userId === user.id) throw badRequest("Membership cannot be transferred to the same user");

    const target = existingTarget
      ? await tx.member.update({
          where: { id: existingTarget.id },
          data: {
            userId: user.id,
            name: identity.name,
            mobile: identity.mobile,
            email: identity.email,
            address: identity.address,
            shares: { increment: source.shares },
            status: "active"
          }
        })
      : await tx.member.create({
          data: {
            tenantId: auth.tenantId,
            projectId: auth.projectId,
            userId: user.id,
            name: identity.name,
            mobile: identity.mobile,
            email: identity.email,
            address: identity.address,
            shares: source.shares
          }
        });

    const updatedSource = await tx.member.update({
      where: { id },
      data: { status: "inactive", shares: 0 }
    });
    await tx.projectMembership.updateMany({
      where: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        memberId: id,
        role: "member"
      },
      data: { isActive: false }
    });
    await tx.projectMembership.upsert({
      where: {
        projectId_userId_role: {
          projectId: auth.projectId,
          userId: user.id,
          role: "member"
        }
      },
      update: { memberId: target.id, isActive: true },
      create: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        userId: user.id,
        memberId: target.id,
        role: "member"
      }
    });
    return { source: updatedSource, sourceBefore: source, target, user, userCreated, settlement };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  const otp = await issueOtp(result.user.mobile, result.user.email);
  const invitationLink = buildProjectInvitationLink(req, {
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    role: "member",
    mobile: result.user.mobile,
    email: result.user.email,
    memberId: result.target.id
  });
  const appDownloadLink = resolveAppDownloadLink(invitationLink);
  let invitationEmailSent = false;
  let invitationEmailError: ReturnType<typeof describeMailFailure> | undefined;
  if (result.user.email) {
    try {
      invitationEmailSent = await sendProjectInvitationEmail({
        to: result.user.email,
        inviteeName: result.user.name,
        projectName: project.name,
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        role: "member",
        mobile: result.user.mobile,
        email: result.user.email,
        memberId: result.target.id,
        invitationLink,
        appDownloadLink,
        otpEmailed: otp.emailed
      });
      if (!invitationEmailSent) invitationEmailError = describeMailFailure();
    } catch (error) {
      invitationEmailError = describeMailFailure(error);
      console.error("[mailer] failed to send transferred member invitation email", error);
    }
  }

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "member.membership_transferred",
    entityType: "member_transfer",
    entityId: id,
    before: { member: result.sourceBefore, settlement: result.settlement },
    after: {
      source_member: result.source,
      target_member: result.target,
      target_user_id: result.user.id,
      transferred_shares: result.sourceBefore.shares,
      reason: body.reason
    }
  });

  return created(res, {
    source_member: result.source,
    target_member: result.target,
    transferred_shares: result.sourceBefore.shares,
    user_created: result.userCreated,
    invitation_link: invitationLink,
    app_download_link: appDownloadLink,
    invitation_email: {
      sent: invitationEmailSent,
      to: result.user.email,
      ...(invitationEmailError ? { error: invitationEmailError } : {})
    },
    sign_in_options: PROJECT_SIGN_IN_OPTIONS
  });
}));

router.patch("/:id", requireProject, requireRoles("owner", "accountant", "admin"), validateParams(idParamSchema), validateBody(memberUpdateSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const body = memberUpdateSchema.parse(req.body);
  const before = await prisma.member.findFirst({
    where: { id, tenantId: auth.tenantId, projectId: auth.projectId }
  });
  if (!before) throw notFound("Member not found");
  await assertMidFree(auth, body.mid, id);

  if (body.status === "inactive" && before.status !== "inactive") {
    if (!auth.roles.includes("owner") && !auth.roles.includes("admin")) {
      throw forbidden("Only an owner or admin can remove a member");
    }
    await assertMemberCanExit(auth.tenantId, auth.projectId, id);
    await assertNoActiveManagementRoles(auth.tenantId, auth.projectId, id);
  }
  if (body.status === "active" && before.status === "inactive" && body.shares === undefined) {
    throw badRequest("shares is required when reactivating a removed member");
  }

  if (body.shares) {
    await assertShareCap({
      tenantId: auth.tenantId,
      projectId: auth.projectId,
      shares: body.status === "inactive" ? 0 : body.shares,
      excludeMemberId: id
    });
  }

  const member = await prisma.$transaction(async (tx) => {
    if (body.status === "inactive" && before.status !== "inactive") {
      await assertMemberCanExit(auth.tenantId, auth.projectId, id, tx);
      await assertNoActiveManagementRoles(auth.tenantId, auth.projectId, id, tx);
    }

    let updated = await tx.member.update({
      where: { id },
      data: {
        name: body.name,
        mobile: body.mobile,
        mid: body.mid,
        shares: body.status === "inactive" ? 0 : body.shares,
        address: body.address,
        email: body.email,
        status: body.status,
        guardians: guardiansForSave(body.guardians)
      }
    });

    let userId = updated.userId;
    // A login is made once the member has their own mobile: on reactivation, or when a mobile is first added.
    const loginMobile = updated.mobile;
    if (!userId && loginMobile && updated.status === "active" && (body.status === "active" || !before.mobile)) {
      const user = await tenantAccounts(tx).upsert({
        where: {
          tenantId_mobile: {
            tenantId: auth.tenantId,
            mobile: loginMobile
          }
        },
        update: { name: updated.name, email: updated.email },
        create: {
          tenantId: auth.tenantId,
          name: updated.name,
          mobile: loginMobile,
          email: updated.email
        }
      });
      userId = user.id;
      updated = await tx.member.update({ where: { id }, data: { userId } });
    }

    if (body.status === "inactive") {
      await tx.projectMembership.updateMany({
        where: { tenantId: auth.tenantId, projectId: auth.projectId, memberId: id, role: "member" },
        data: { isActive: false }
      });
    } else if (userId && updated.status === "active" && (body.status === "active" || !before.userId)) {
      await tx.projectMembership.upsert({
        where: {
          projectId_userId_role: {
            projectId: auth.projectId,
            userId,
            role: "member"
          }
        },
        update: { memberId: id, isActive: true },
        create: {
          tenantId: auth.tenantId,
          projectId: auth.projectId,
          userId,
          memberId: id,
          role: "member"
        }
      });
    }

    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

  const auditAction = body.status === "inactive" && before.status !== "inactive"
    ? "member.removed"
    : body.status === "active" && before.status !== "active"
      ? "member.reactivated"
      : "member.updated";

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: auditAction,
    entityType: "member",
    entityId: member.id,
    before,
    after: member
  });

  return ok(res, member);
}));

export { router as membersRouter };
