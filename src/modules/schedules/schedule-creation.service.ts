import { Prisma, ScheduleStatus } from "@prisma/client";
import { badRequest } from "../../core/http/api-error.js";
import { prisma } from "../../core/prisma/client.js";

type CreateScheduleWithUnitAmountInput = {
  tenantId: string;
  projectId: string;
  name: string;
  unitAmount: number;
  dueDate: Date;
  status: ScheduleStatus;
  penaltyPolicy?: unknown;
  createdById: string;
  recurringScheduleId?: string;
};

function toJsonValue(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

async function applyAdvanceToNewDues(tx: Prisma.TransactionClient, input: {
  tenantId: string;
  projectId: string;
  scheduleId: string;
  dues: Array<{ id: string; memberId: string; amount: number }>;
}) {
  const memberIds = [...new Set(input.dues.map((due) => due.memberId))];
  if (memberIds.length === 0) return { autoAppliedTotal: 0 };

  const advances = await tx.deposit.findMany({
    where: {
      tenantId: input.tenantId,
      projectId: input.projectId,
      status: "confirmed",
      allocate: "advance",
      memberId: { in: memberIds }
    },
    include: { allocations: { select: { amount: true } } },
    orderBy: { createdAt: "asc" }
  });

  const advancesByMember = new Map<string, Array<{ id: string; remaining: number }>>();
  for (const advance of advances) {
    const consumed = advance.allocations.reduce((sum, allocation) => sum + allocation.amount, 0);
    const remaining = Math.max(0, advance.amount - consumed - advance.refundedAmount);
    if (remaining <= 0) continue;
    const list = advancesByMember.get(advance.memberId) ?? [];
    list.push({ id: advance.id, remaining });
    advancesByMember.set(advance.memberId, list);
  }

  let autoAppliedTotal = 0;
  for (const due of input.dues) {
    const memberAdvances = advancesByMember.get(due.memberId) ?? [];
    if (memberAdvances.length === 0) continue;

    let dueRemaining = due.amount;
    let appliedForDue = 0;
    for (const advance of memberAdvances) {
      if (dueRemaining <= 0) break;
      if (advance.remaining <= 0) continue;

      const applied = Math.min(dueRemaining, advance.remaining);
      if (applied <= 0) continue;
      advance.remaining -= applied;
      dueRemaining -= applied;
      appliedForDue += applied;
      autoAppliedTotal += applied;

      await tx.depositAllocation.create({
        data: {
          tenantId: input.tenantId,
          projectId: input.projectId,
          depositId: advance.id,
          dueId: due.id,
          scheduleId: input.scheduleId,
          amount: applied
        }
      });
    }

    if (appliedForDue > 0) {
      await tx.due.update({
        where: { id: due.id },
        data: {
          paidAmount: { increment: appliedForDue },
          status: dueRemaining <= 0 ? "paid" : "partial",
          paidAt: dueRemaining <= 0 ? new Date() : null
        }
      });
    }
  }

  return { autoAppliedTotal };
}

export async function createScheduleWithUnitAmount(input: CreateScheduleWithUnitAmountInput) {
  const dueStatus = input.dueDate.getTime() > Date.now() ? "upcoming" : "due";

  const result = await prisma.$transaction(async (tx) => {
    // Project access does not imply share ownership. Bill saved members only;
    // adding a schedule must not enroll owners, admins or accountants.
    const activeMembers = await tx.member.findMany({
      where: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        status: "active",
        shares: { gt: 0 }
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, shares: true }
    });
    if (activeMembers.length === 0) throw badRequest("At least one active member with shares is required");

    const duesPayload = activeMembers.map((member) => ({
      memberId: member.id,
      amount: input.unitAmount * member.shares
    }));
    const totalAmount = duesPayload.reduce((sum, due) => sum + due.amount, 0);
    const schedule = await tx.schedule.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        recurringScheduleId: input.recurringScheduleId,
        name: input.name,
        unitAmount: input.unitAmount,
        totalAmount,
        dueDate: input.dueDate,
        status: input.status,
        penaltyPolicy: toJsonValue(input.penaltyPolicy),
        createdById: input.createdById
      }
    });

    const dues = await Promise.all(duesPayload.map((due) => tx.due.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        scheduleId: schedule.id,
        memberId: due.memberId,
        amount: due.amount,
        dueDate: input.dueDate,
        status: dueStatus
      },
      select: { id: true, memberId: true, amount: true }
    })));

    const autoApplied = await applyAdvanceToNewDues(tx, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      scheduleId: schedule.id,
      dues
    });

    return {
      schedule,
      duesCreated: dues.length,
      autoAppliedTotal: autoApplied.autoAppliedTotal
    };
  });

  return result;
}

type CreateScheduleWithMemberAmountsInput = {
  tenantId: string;
  projectId: string;
  name: string;
  dueDate: Date;
  status: ScheduleStatus;
  penaltyPolicy?: unknown;
  createdById: string;
  /** One due per member. Members with a zero amount get no due. */
  amounts: Array<{ memberId: string; amount: number }>;
};

/**
 * Creates a schedule whose dues have their own amount per member (a land contribution
 * call). Advance credit is applied exactly as for per-share schedules. The optional
 * hook runs in the same transaction, so links to the schedule commit together with it.
 */
export async function createScheduleWithMemberAmounts(
  input: CreateScheduleWithMemberAmountsInput,
  afterCreate?: (tx: Prisma.TransactionClient, schedule: { id: string }) => Promise<void>
) {
  const dueStatus = input.dueDate.getTime() > Date.now() ? "upcoming" : "due";
  const amounts = input.amounts.filter((row) => row.amount > 0);
  if (amounts.length === 0) throw badRequest("Enter an amount for at least one member");
  if (new Set(amounts.map((row) => row.memberId)).size !== amounts.length) throw badRequest("Each member can appear only once in a call");
  if (amounts.some((row) => !Number.isSafeInteger(row.amount))) throw badRequest("Amounts must be whole taka");
  const totalAmount = amounts.reduce((sum, row) => sum + row.amount, 0);
  if (totalAmount > 2147483647) throw badRequest("The call total is larger than the supported amount");

  return prisma.$transaction(async (tx) => {
    const members = await tx.member.findMany({
      where: { tenantId: input.tenantId, projectId: input.projectId, status: "active", id: { in: amounts.map((row) => row.memberId) } },
      select: { id: true }
    });
    if (members.length !== amounts.length) throw badRequest("Every member in a call must be an active member of this project");

    const schedule = await tx.schedule.create({
      data: {
        tenantId: input.tenantId,
        projectId: input.projectId,
        name: input.name,
        unitAmount: null,
        totalAmount,
        dueDate: input.dueDate,
        status: input.status,
        penaltyPolicy: toJsonValue(input.penaltyPolicy),
        createdById: input.createdById
      }
    });
    const dues = [];
    for (const row of amounts) {
      dues.push(await tx.due.create({
        data: {
          tenantId: input.tenantId,
          projectId: input.projectId,
          scheduleId: schedule.id,
          memberId: row.memberId,
          amount: row.amount,
          dueDate: input.dueDate,
          status: dueStatus
        },
        select: { id: true, memberId: true, amount: true }
      }));
    }
    const autoApplied = await applyAdvanceToNewDues(tx, {
      tenantId: input.tenantId,
      projectId: input.projectId,
      scheduleId: schedule.id,
      dues
    });
    if (afterCreate) await afterCreate(tx, schedule);
    return { schedule, duesCreated: dues.length, autoAppliedTotal: autoApplied.autoAppliedTotal };
  });
}
