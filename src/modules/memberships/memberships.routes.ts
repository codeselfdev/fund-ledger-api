import { tenantAccounts } from "../../core/identity/tenant-accounts.js";
import { assertPersonCapacity } from "../../core/subscription/quota.service.js";
import { Router } from "express";
import { roleResponse } from "../project-roles/project-roles.routes.js";
import { z } from "zod";
import { Role } from "@prisma/client";
import { asyncHandler } from "../../core/http/async-handler.js";
import { badRequest, conflict, notFound } from "../../core/http/api-error.js";
import { created, ok } from "../../core/http/response.js";
import { prisma } from "../../core/prisma/client.js";
import { requireProject, requireRoles } from "../../core/security/auth.middleware.js";
import { requireProjectContext } from "../../core/security/auth.context.js";
import { ensureUserProjectMember, ensureUserProjectMemberRecord } from "../../core/security/member-link.service.js";
import { idParamSchema } from "../../core/validation/common.schemas.js";
import { validateBody, validateParams } from "../../core/validation/validate.js";
import { writeAudit } from "../../core/audit/audit.service.js";
import { assertRoleGrantAllowed } from "./role-grant.policy.js";
import { issueOtp } from "../auth/auth.service.js";
import {
  buildProjectInvitationLink,
  buildProjectInvitationSummary,
  projectSignInOptions,
  resolveAppDownloadLink,
  sendProjectInvitationEmail
} from "../../core/invitations/project-invitation.service.js";

const router = Router();

const updateMembershipSchema = z.object({
  also_member: z.literal(true).optional(),
  role: z.nativeEnum(Role).optional(),
  custom_role_id: z.string().min(1).nullable().optional(),
  is_active: z.boolean().optional()
});

const createMembershipSchema = z
  .object({
    user_id: z.string().min(1).optional(),
    mobile: z.string().min(6).optional(),
    name: z.string().min(2).optional(),
    email: z.string().email().optional(),
    role: z.nativeEnum(Role),
    custom_role_id: z.string().min(1).optional(),
    also_member: z.boolean().default(false)
  })
  .refine((v) => v.user_id != null || v.mobile != null || v.email != null, {
    message: "user_id, mobile, or email is required",
    path: ["user_id"]
  });

function isSyntheticMobile(mobile: string) {
  return !mobile || mobile.startsWith("g:") || mobile.startsWith("e:");
}

router.get("/", requireProject, requireRoles("owner", "admin"), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const memberships = await prisma.projectMembership.findMany({
    where: { tenantId: auth.tenantId, projectId: auth.projectId },
    include: { customRole: true, user: { select: { id: true, identity: {select: {name: true, mobile: true, email: true}} } } },
    orderBy: { createdAt: "asc" }
  });

  return ok(res, memberships.map((membership) => ({
    id: membership.id,
    role: membership.role,
    custom_role_id: membership.customRoleId,
    custom_role: membership.customRole ? roleResponse(membership.customRole) : null,
    is_active: membership.isActive,
    member_id: membership.memberId,
    user: { id: membership.user.id, name: membership.user.identity.name, email: membership.user.identity.email,
      mobile: isSyntheticMobile(membership.user.identity.mobile ?? '') ? null : membership.user.identity.mobile
    }
  })));
}));

router.post("/", requireProject, requireRoles("owner", "admin"), validateBody(createMembershipSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const body = req.body as z.infer<typeof createMembershipSchema>;
  await assertPersonCapacity(auth.tenantId, body);

  const project = await prisma.project.findFirstOrThrow({
    where: { id: auth.projectId, tenantId: auth.tenantId }
  });

  if (body.custom_role_id && body.role !== 'auditor') throw badRequest('Custom role assignments use the auditor storage role');
  assertRoleGrantAllowed({ actorRoles: auth.roles, nextRole: body.role });
  const result = await prisma.$transaction(async (tx) => {
    if (body.custom_role_id) {
      const role = await tx.projectRole.updateMany({ where: { id: body.custom_role_id, projectId: auth.projectId, tenantId: auth.tenantId }, data: { updatedAt: new Date() } });
      if (!role.count) throw notFound('Custom role not found for this project');
    }
    const normalizedEmail = body.email?.trim().toLowerCase();
    const matchingUsers = body.user_id
      ? await tenantAccounts(tx).findMany({
          where: { id: body.user_id, tenantId: auth.tenantId, isActive: true }
        })
      : await tenantAccounts(tx).findMany({
          where: {
            tenantId: auth.tenantId,
            isActive: true,
            OR: [
              ...(body.mobile ? [{ mobile: body.mobile }] : []),
              ...(normalizedEmail ? [{ email: { equals: normalizedEmail, mode: "insensitive" as const } }] : [])
            ]
          },
          take: 2
        });
    if (matchingUsers.length > 1) {
      throw conflict("The supplied mobile and email belong to different users");
    }
    let user = matchingUsers[0] ?? null;
    let userCreated = false;

    if (!user && body.user_id) {
      throw notFound("No active user found for the given identity");
    }
    if (!user) {
      if (!body.mobile) {
        throw notFound("No active user was found for this email. Add the member first or provide mobile and name.");
      }
      if (!body.name) {
        throw badRequest("name is required when creating a new user");
      }
      user = await tenantAccounts(tx).create({
        data: {
          tenantId: auth.tenantId,
          name: body.name,
          mobile: body.mobile!,
          email: normalizedEmail
        }
      });
      userCreated = true;
    } else if (body.name || body.email) {
      user = await tenantAccounts(tx).update({
        where: { id: user.id },
        data: {
          ...(body.name ? { name: body.name } : {}),
          ...(normalizedEmail ? { email: normalizedEmail } : {})
        }
      });
    }

    const existing = await tx.projectMembership.findFirst({
      where: { projectId: auth.projectId, userId: user.id, role: body.role }
    });
    if (existing?.isActive) {
      throw conflict("This user already has that role on the project");
    }

    const ensured = body.role === "member" || body.also_member
      ? await ensureUserProjectMember(tx, {
          tenantId: auth.tenantId,
          projectId: auth.projectId,
          user: { id: user.id,
            name: user.name,
            mobile: user.mobile,
            email: user.email
          },
          defaultShares: 0
        })
      : null;

    if (existing) {
      const membership = await tx.projectMembership.update({
        where: { id: existing.id },
        data: { isActive: true, memberId: ensured?.memberId ?? null, customRoleId: body.custom_role_id ?? null }
      });
      return { user, membership, userCreated, reactivated: true, before: existing };
    }

    if (body.role === "member") {
      const membership = await tx.projectMembership.findFirstOrThrow({
        where: {
          tenantId: auth.tenantId,
          projectId: auth.projectId,
          userId: user.id,
          role: "member"
        }
      });
      return { user, membership, userCreated, reactivated: false, before: null };
    }

    const membership = await tx.projectMembership.create({
      data: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        userId: user.id,
        memberId: ensured?.memberId ?? null,
        role: body.role,
        customRoleId: body.custom_role_id ?? null
      }
    });

    return { user, membership, userCreated, reactivated: false, before: null };
  });

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: result.reactivated ? "membership.reactivated" : "membership.created",
    entityType: "project_membership",
    entityId: result.membership.id,
    before: result.before,
    after: result.membership
  });

  const phoneMobile = isSyntheticMobile(result.user.mobile) ? null : result.user.mobile;
  const otp = phoneMobile
    ? await issueOtp(phoneMobile, result.user.email)
    : { code: null, emailed: false };
  const membershipLink = buildProjectInvitationLink(req, {
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    role: result.membership.role,
    mobile: phoneMobile,
    email: result.user.email,
    memberId: result.membership.memberId ?? undefined
  });
  const appDownloadLink = resolveAppDownloadLink(membershipLink);
  let invitationEmailSent = false;
  if (result.user.email) {
    try {
      invitationEmailSent = await sendProjectInvitationEmail({
        to: result.user.email,
        inviteeName: result.user.name,
        projectName: project.name,
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        role: result.membership.role,
        mobile: phoneMobile,
        email: result.user.email,
        memberId: result.membership.memberId ?? undefined,
        invitationLink: membershipLink,
        appDownloadLink,
        otpEmailed: otp.emailed
      });
    } catch (error) {
      console.error("[mailer] failed to send membership invitation email", error);
    }
  }

  return created(res, {
    id: result.membership.id,
    role: result.membership.role,
    custom_role_id: result.membership.customRoleId,
    is_active: result.membership.isActive,
    member_id: result.membership.memberId,
    user_id: result.user.id,
    user_created: result.userCreated,
    user: { id: result.user.id, name: result.user.name, mobile: phoneMobile, email: result.user.email },
    otp: {
      sent: phoneMobile != null,
      emailed: otp.emailed
    },
    membershipLink,
    membership_link: membershipLink,
    appDownloadLink,
    app_download_link: appDownloadLink,
    invitationEmail: {
      sent: invitationEmailSent,
      to: result.user.email
    },
    signInOptions: projectSignInOptions(phoneMobile != null),
    onboardingSummary: buildProjectInvitationSummary({
      inviteeName: result.user.name,
      projectName: project.name,
      role: result.membership.role,
      phoneOtpAvailable: phoneMobile != null
    })
  });
}));

router.patch("/:id", requireProject, requireRoles("owner", "admin"), validateParams(idParamSchema), validateBody(updateMembershipSchema), asyncHandler(async (req, res) => {
  const auth = requireProjectContext(req);
  const { id } = req.params as z.infer<typeof idParamSchema>;
  const body = req.body as z.infer<typeof updateMembershipSchema>;

  const before = await prisma.projectMembership.findFirst({
    where: { id, tenantId: auth.tenantId, projectId: auth.projectId }
  });
  if (!before) throw notFound("Membership not found");
  assertRoleGrantAllowed({ actorRoles: auth.roles, currentRole: before.role, currentActive: before.isActive, nextRole: body.role ?? before.role, nextActive: body.is_active ?? before.isActive });

  const nextCustomRoleId = body.custom_role_id !== undefined ? body.custom_role_id : body.role !== undefined ? null : before.customRoleId;
  if (nextCustomRoleId && (body.role ?? before.role) !== 'auditor') throw badRequest('Custom role assignments use the auditor storage role');
  const disabling = body.is_active === false || (body.role && body.role !== before.role);
  if (before.role === "owner" && before.isActive && disabling) {
    const otherActiveOwners = await prisma.projectMembership.count({
      where: {
        tenantId: auth.tenantId,
        projectId: auth.projectId,
        role: "owner",
        isActive: true,
        id: { not: id }
      }
    });
    if (otherActiveOwners === 0) throw badRequest("Cannot remove the project's only active owner");
  }

  if (body.role && body.role !== before.role) {
    const clash = await prisma.projectMembership.findFirst({
      where: { projectId: auth.projectId, userId: before.userId, role: body.role }
    });
    if (clash) throw conflict("This user already has that role on the project");
  }

  const nextRole = body.role ?? before.role;
  const nextIsActive = body.is_active ?? before.isActive;
  const membership = await prisma.$transaction(async (tx) => {
    if (nextCustomRoleId) {
      const role = await tx.projectRole.updateMany({ where: { id: nextCustomRoleId, projectId: auth.projectId, tenantId: auth.tenantId }, data: { updatedAt: new Date() } });
      if (!role.count) throw notFound('Custom role not found for this project');
    }
    let memberId: string | null | undefined;

    if (nextIsActive && (nextRole === "member" || body.also_member)) {
      const targetUser = await tenantAccounts(tx).findFirstOrThrow({
        where: { id: before.userId, tenantId: auth.tenantId, isActive: true },
        select: { id: true, name: true, mobile: true, email: true }
      });
      const ensured = before.role === "member" || body.also_member
        ? await ensureUserProjectMember(tx, {
            tenantId: auth.tenantId,
            projectId: auth.projectId,
            user: targetUser,
            defaultShares: 0
          })
        : await ensureUserProjectMemberRecord(tx, {
            tenantId: auth.tenantId,
            projectId: auth.projectId,
            user: targetUser,
            defaultShares: 0
          });
      memberId = ensured.memberId;
    } else if (nextRole !== "member") {
      memberId = null;
    }

    return tx.projectMembership.update({
      where: { id },
      data: {
        customRoleId: nextCustomRoleId,
        ...(body.role !== undefined ? { role: body.role } : {}),
        ...(body.is_active !== undefined ? { isActive: body.is_active } : {}),
        ...(memberId !== undefined ? { memberId } : {})
      }
    });
  });

  await writeAudit({
    tenantId: auth.tenantId,
    projectId: auth.projectId,
    actorUserId: auth.userId,
    action: "membership.updated",
    entityType: "project_membership",
    entityId: membership.id,
    before,
    after: membership
  });

  return ok(res, {
    id: membership.id,
    role: membership.role,
    is_active: membership.isActive,
    member_id: membership.memberId
  });
}));

export { router as membershipsRouter };
