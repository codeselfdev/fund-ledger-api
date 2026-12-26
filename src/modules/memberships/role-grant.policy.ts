import { forbidden } from "../../core/http/api-error.js";

/**
 * Who may give or take away a project role through Roles & access:
 * - ownership is never given here (it comes with the organization or a transfer);
 * - an owner's role is never changed here, and only an owner can remove or restore an owner;
 * - only an owner can make someone an admin, change an admin's role, or remove an admin.
 * Owners and admins manage every other role. Linking a person as a member is not a role change.
 */
export function assertRoleGrantAllowed(input: {
  actorRoles: readonly string[];
  /** Absent when the membership is being created. */
  currentRole?: string | null;
  currentActive?: boolean;
  nextRole: string;
  nextActive?: boolean;
}) {
  const owner = input.actorRoles.includes("owner");
  const creating = input.currentRole == null;
  const roleChanges = !creating && input.currentRole !== input.nextRole;
  const removing = !creating && input.currentActive !== false && input.nextActive === false;
  const granting = creating || roleChanges || (input.currentActive === false && input.nextActive === true);

  if (input.nextRole === "owner" && (creating || roleChanges)) throw forbidden("Ownership can't be given from Roles & access.");
  if (input.currentRole === "owner" && roleChanges) throw forbidden("An owner's role can't be changed here.");
  if (input.currentRole === "owner" && (removing || granting) && !owner) throw forbidden("Only an owner can remove or restore an owner.");
  const touchesAdmin = (input.nextRole === "admin" && granting) || (input.currentRole === "admin" && (roleChanges || removing));
  if (touchesAdmin && !owner) throw forbidden("Only the project owner can add or remove admins.");
}
