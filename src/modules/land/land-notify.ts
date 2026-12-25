import type { Role } from "@prisma/client";
import { prisma } from "../../core/prisma/client.js";
import { notifyProjectMembers } from "../../core/notifications/notification.service.js";
import { sendMail } from "../../core/mail/mailer.service.js";

type Scope = { tenantId: string; projectId: string };

/** Land notification types, so the app can route them and tests can name them. */
export enum LandNotice {
  CallRaised = "land.call_raised",
  PayoutMade = "land.payout_made",
  TransferRequested = "land.transfer_requested",
  TransferCompleted = "land.transfer_completed",
  TransferRejected = "land.transfer_rejected",
  UnitsAllocated = "land.units_allocated",
  UnitHandedOver = "land.unit_handed_over",
  InvestorExpenseSubmitted = "land.investor_expense_submitted",
  InvestorExpenseApproved = "land.investor_expense_approved",
  InvestorExpenseRejected = "land.investor_expense_rejected",
  ShareClaimRequested = "land.share_claim_requested",
  ShareClaimApproved = "land.share_claim_approved",
  ShareClaimDeclined = "land.share_claim_declined"
}

type Notice = {
  type: LandNotice; title: string; body: string; actorUserId?: string; entityType?: string; entityId?: string;
  memberIds?: string[]; userIds?: string[]; roles?: Role[];
  /** Also email the people reached, when they have an email address. */
  email?: boolean;
};

/**
 * In-app and push notice to people in a land (or shareholders') project, and an email copy when asked.
 * Never throws: a failed notice must not undo the money or records it reports on.
 */
export async function landNotify(scope: Scope, notice: Notice) {
  if (notice.memberIds && notice.memberIds.length === 0) return;
  try {
    await notifyProjectMembers({ ...scope, actorUserId: notice.actorUserId, type: notice.type, title: notice.title, body: notice.body, entityType: notice.entityType, entityId: notice.entityId, memberIds: notice.memberIds, userIds: notice.userIds, roles: notice.roles });
    if (!notice.email) return;
    const memberships = await prisma.projectMembership.findMany({
      where: { ...scope, isActive: true, user: { isActive: true }, ...(notice.memberIds ? { memberId: { in: notice.memberIds } } : {}), ...(notice.userIds ? { userId: { in: notice.userIds } } : {}), ...(notice.roles ? { role: { in: notice.roles } } : {}), ...(notice.actorUserId ? { userId: { not: notice.actorUserId } } : {}) },
      include: { user: { select: { identity: { select: { email: true } } } }, project: { select: { name: true } } }
    });
    const emails = [...new Set(memberships.map((row) => row.user.identity.email).filter((email): email is string => !!email))];
    const project = memberships[0]?.project.name ?? "your project";
    await Promise.all(emails.map((to) => sendMail({ to, subject: `${notice.title} · ${project}`, text: `${notice.body}\n\nOpen Fund Nesta to see the details.\n\n${project}` }).catch(() => false)));
  } catch (error) {
    console.error("[land-notify] failed", notice.type, error);
  }
}
