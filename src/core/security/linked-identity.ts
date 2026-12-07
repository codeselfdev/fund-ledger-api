import { prisma } from "../prisma/client.js";
import { forbidden } from "../http/api-error.js";
import { tenantAccounts } from "../identity/tenant-accounts.js";
/** Organization access comes exclusively from memberships of one global user. */
/**
 * Person records that belong to one human: the primary record plus every login linked to it.
 * `rootId` is the primary record, so it stays the same whichever linked login is signed in.
 */
export async function identityGroup(personId: string) {
  const person = await prisma.user.findUnique({ where: { id: personId }, select: { id: true, linkedToId: true } });
  const rootId = person?.linkedToId ?? personId;
  const people = await prisma.user.findMany({ where: { OR: [{ id: rootId }, { linkedToId: rootId }] }, select: { id: true } });
  return { rootId, personIds: [...new Set([personId, ...people.map(row => row.id)])] };
}

export async function linkedIdentityUsers(accountId: string) {
  const actor = await tenantAccounts(prisma).findUniqueOrThrow({where:{id:accountId}});
  if (!actor.isActive) throw forbidden("Account is inactive");
  const group = await identityGroup(actor.userId);
  const users = await tenantAccounts(prisma).findMany({where:{userId:{in:group.personIds},isActive:true}});
  return {rootId:group.rootId,personId:actor.userId,personIds:group.personIds,users,userIds:users.map(user=>user.id)};
}
