import type { Request } from "express";
import type { Role } from "@prisma/client";
import { env } from "../../config/env.js";
import { sendMail } from "../mail/mailer.service.js";

export const PROJECT_SIGN_IN_OPTIONS = [
  {
    method: "google",
    label: "Sign in with Google",
    description: "Use the Gmail or Google account email on the invitation"
  },
  {
    method: "otp",
    label: "Sign in with OTP",
    description: "Enter the OTP sent to your phone or email"
  }
] as const;

type ProjectInvitationLinkInput = {
  tenantId: string;
  projectId: string;
  role: Role;
  mobile?: string | null;
  email?: string | null;
  invitationId?: string;
  memberId?: string;
};

type ProjectInvitationEmailInput = ProjectInvitationLinkInput & {
  to: string;
  inviteeName: string;
  projectName: string;
  invitationLink: string;
  appDownloadLink: string;
  otpEmailed?: boolean;
  /** How the role reads to the invitee, e.g. "investor" for a member of a land project. */
  roleLabel?: string;
  portalDescription?: string;
};

export const LAND_INVESTOR_PORTAL_DESCRIPTION = "After signing in, you can follow the project stage by stage, add your investment, see every expense and shareholder, post expenses for an admin to approve, and add or view project documents.";

/** Words for the invitation, so a land project's members are invited as investors. */
export function invitationWording(projectType: string, role: Role): { roleLabel: string; portalDescription?: string } {
  if (projectType === "land_development" && role === "member") return { roleLabel: "investor", portalDescription: LAND_INVESTOR_PORTAL_DESCRIPTION };
  return { roleLabel: role };
}

function publicApiOrigin(req?: Request) {
  if (env.googleOAuth.publicApiUrl) return env.googleOAuth.publicApiUrl.replace(/\/$/, "");
  if (!req) return "";
  const proto = (req.get("x-forwarded-proto") ?? req.protocol ?? "http").split(",")[0]?.trim() || "http";
  const host = req.get("x-forwarded-host") ?? req.get("host");
  return host ? `${proto}://${host}` : "";
}

function appendQueryParams(uri: string, params: Record<string, string | undefined>): string {
  const definedParams = Object.fromEntries(
    Object.entries(params).filter(([, value]) => value !== undefined && value.length > 0)
  ) as Record<string, string>;

  try {
    const url = new URL(uri);
    for (const [key, value] of Object.entries(definedParams)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  } catch {
    const qs = new URLSearchParams(definedParams).toString();
    if (!qs) return uri;
    const hashIndex = uri.indexOf("#");
    const base = hashIndex >= 0 ? uri.slice(0, hashIndex) : uri;
    const hash = hashIndex >= 0 ? uri.slice(hashIndex) : "";
    return `${base}${base.includes("?") ? "&" : "?"}${qs}${hash}`;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function buildProjectInvitationLink(req: Request | undefined, input: ProjectInvitationLinkInput) {
  const base = env.app.inviteUrl ?? env.app.downloadUrl ?? "fundnesta://invite";
  return appendQueryParams(base, {
    tenant_id: input.tenantId,
    project_id: input.projectId,
    role: input.role,
    mobile: input.mobile ?? undefined,
    email: input.email ?? undefined,
    invitation_id: input.invitationId,
    member_id: input.memberId,
    api_url: publicApiOrigin(req) || undefined
  });
}

export function resolveAppDownloadLink(fallbackLink: string) {
  return env.app.downloadUrl ?? fallbackLink;
}

export function buildProjectInvitationSummary(input: {
  inviteeName: string;
  projectName: string;
  role: Role;
  roleLabel?: string;
  phoneOtpAvailable?: boolean;
}) {
  const signInMethod = input.phoneOtpAvailable === false ? "Google" : "Google or phone OTP";
  return `${input.inviteeName} has been added to ${input.projectName} as ${input.roleLabel ?? input.role}. They can open the invitation link, download the app if needed, and sign in with ${signInMethod}.`;
}

export function projectSignInOptions(phoneOtpAvailable: boolean) {
  return phoneOtpAvailable
    ? PROJECT_SIGN_IN_OPTIONS
    : PROJECT_SIGN_IN_OPTIONS.filter((option) => option.method === "google");
}

/**
 * Subject and body of an invitation email: the Google Play page for Android, the web app for an iPhone or a
 * computer, and the invitation link for someone who already has the app (it can be an app-only fundnesta:// link).
 */
export function projectInvitationEmailContent(input: ProjectInvitationEmailInput) {
  const safeName = escapeHtml(input.inviteeName);
  const safeProjectName = escapeHtml(input.projectName);
  const roleLabel = input.roleLabel ?? input.role;
  const safeRole = escapeHtml(roleLabel);
  const safeInvitationLink = escapeHtml(input.invitationLink);
  const safeDownloadLink = escapeHtml(input.appDownloadLink);
  const safeEmail = input.email ? escapeHtml(input.email) : "";
  const safeMobile = input.mobile ? escapeHtml(input.mobile) : "";
  const otpLine = input.mobile
    ? input.otpEmailed
      ? "We also sent a short-lived OTP code to your email. You can request a fresh code from the app anytime."
      : "You can request a fresh OTP code from the app when signing in with your phone."
    : "Sign in with the Google account associated with this invitation.";

  const portalDescription = input.portalDescription ?? (input.role === "employee"
    ? "After signing in, open your project to check in and out, view your assigned work, payslips, leave, bills and provident fund."
    : "After signing in, you can view the project, shares, dues, and payment activity.");
  const googleText = input.email
    ? `Google: continue with the Google account for ${input.email}.`
    : "Google: continue with the Gmail or Google account shared with the project admin.";

  const androidLink = env.app.androidUrl, webLink = env.app.webUrl;
  const safeAndroidLink = escapeHtml(androidLink), safeWebLink = escapeHtml(webLink);
  // A separate download page only when one is configured and it is not the same store page.
  const otherDownload = ![input.invitationLink, androidLink, webLink].includes(input.appDownloadLink) ? input.appDownloadLink : null;
  return {
    subject: `Join ${input.projectName} on Fund Nesta`,
    text: [
      `Hi ${input.inviteeName},`,
      "",
      `You have been added to ${input.projectName} as ${roleLabel}.`,
      `Android: install Fund Nesta from Google Play: ${androidLink}`,
      `iPhone or computer: open Fund Nesta in your browser: ${webLink}`,
      `Already have the app? Open your invitation: ${input.invitationLink}`,
      ...(otherDownload ? [`Download or open the app: ${otherDownload}`] : []),
      "",
      "Sign in options:",
      googleText,
      ...(input.mobile ? [`Phone OTP: use ${input.mobile} and enter the OTP code sent during sign-in.`] : []),
      otpLine,
      "",
      portalDescription
    ].join("\n"),
    html: `
      <p>Hi ${safeName},</p>
      <p>You have been added to <strong>${safeProjectName}</strong> as <strong>${safeRole}</strong>.</p>
      <p><strong>Android:</strong> <a href="${safeAndroidLink}">Install Fund Nesta from Google Play</a></p>
      <p><strong>iPhone or computer:</strong> <a href="${safeWebLink}">Open Fund Nesta in your browser</a></p>
      <p>Already have the app? <a href="${safeInvitationLink}">Open your invitation</a></p>
      ${otherDownload ? `<p><a href="${safeDownloadLink}">Download or open the Fund Nesta app</a></p>` : ""}
      <p>Sign in options:</p>
      <ul>
        <li>Google: ${safeEmail ? `continue with <strong>${safeEmail}</strong>.` : "continue with the Gmail or Google account shared with the project admin."}</li>
        ${safeMobile ? `<li>Phone OTP: use <strong>${safeMobile}</strong> and enter the OTP code sent during sign-in.</li>` : ""}
      </ul>
      <p>${escapeHtml(otpLine)}</p>
      <p>${escapeHtml(portalDescription)}</p>
    `
  };
}

export async function sendProjectInvitationEmail(input: ProjectInvitationEmailInput): Promise<boolean> {
  return sendMail({ to: input.to, ...projectInvitationEmailContent(input) });
}
