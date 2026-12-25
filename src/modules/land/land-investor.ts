import type { Prisma, Role } from "@prisma/client";
import { prisma } from "../../core/prisma/client.js";

type Db = Prisma.TransactionClient | typeof prisma;
type Scope = { tenantId: string; projectId: string };

/** Roles that work on a land project rather than invest in it. */
export const LAND_TEAM_ROLES: Role[] = ["owner", "admin", "accountant", "approver", "cashier", "auditor"];

/**
 * In a land development project every member is an investor: they put money in, post expenses for an
 * owner or admin to approve, add documents and follow the project and its shareholders.
 */
export function isLandInvestorOnly(roles: readonly Role[]) {
  return roles.includes("member") && !roles.some((role) => LAND_TEAM_ROLES.includes(role));
}

export async function isLandProject(db: Db, scope: Scope) {
  return Boolean(await db.project.findFirst({ where: { id: scope.projectId, tenantId: scope.tenantId, projectType: "land_development", isActive: true }, select: { id: true } }));
}

/** People in this land project who are investors only, so expenses they post wait for an owner or admin. */
export async function landInvestorUserIds(db: Db, scope: Scope, userIds?: readonly string[]) {
  if (!await isLandProject(db, scope)) return new Set<string>();
  const memberships = await db.projectMembership.findMany({
    where: { ...scope, isActive: true, ...(userIds ? { userId: { in: [...userIds] } } : {}) },
    select: { userId: true, role: true }
  });
  const roles = new Map<string, Role[]>();
  for (const row of memberships) roles.set(row.userId, [...(roles.get(row.userId) ?? []), row.role]);
  return new Set([...roles].filter(([, list]) => isLandInvestorOnly(list)).map(([userId]) => userId));
}

export const canDecideInvestorExpense = (roles: readonly Role[]) => roles.some((role) => role === "owner" || role === "admin");
export const INVESTOR_EXPENSE_NEEDS_ADMIN = "An investor posted this expense, so an owner or admin approves it.";
export const INVESTOR_LINK_RULE = "Investors can tag a stage only on an expense they posted, while it waits for approval.";
