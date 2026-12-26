import { z } from "zod";
import type { Prisma } from "@prisma/client";

/** A member may have no phone of their own; up to this many guardians can be reached for them. */
export const MAX_MEMBER_GUARDIANS = 3;

const blankToNull = (value: unknown) => typeof value === "string" && !value.trim() ? null : value;

/** Someone who acts for a member: a husband, son, brother or a trusted contact. */
export const memberGuardianSchema = z.object({
  name: z.string().trim().min(2).max(150),
  relation: z.preprocess(blankToNull, z.string().trim().max(60).nullable().optional()),
  mobile: z.preprocess(blankToNull, z.string().trim().min(6).max(32).nullable().optional())
});
export const memberGuardiansSchema = z.array(memberGuardianSchema).max(MAX_MEMBER_GUARDIANS);

/** Blank text means "no mobile". */
export const optionalMemberMobile = z.preprocess(blankToNull, z.string().trim().min(6).max(32).nullable().optional());

export interface MemberGuardian { name: string; relation: string | null; mobile: string | null }

/** Saved guardians, cleaned: blank fields become null and anything malformed is dropped. */
export function memberGuardians(raw: unknown): MemberGuardian[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const parsed = memberGuardianSchema.safeParse(item);
    return parsed.success ? [{ name: parsed.data.name, relation: parsed.data.relation ?? null, mobile: parsed.data.mobile ?? null }] : [];
  }).slice(0, MAX_MEMBER_GUARDIANS);
}

/** What to store for guardians sent by a form or import. */
export function guardiansForSave(list: z.infer<typeof memberGuardiansSchema> | undefined): Prisma.InputJsonValue | undefined {
  return list === undefined ? undefined : memberGuardians(list).map((item) => ({ name: item.name, relation: item.relation, mobile: item.mobile }));
}

/** The number to call or message about a member: their own, else the first guardian who has one. */
export function memberContact(member: { mobile: string | null; guardians?: unknown }): { mobile: string | null; via: MemberGuardian | null } {
  if (member.mobile) return { mobile: member.mobile, via: null };
  const guardian = memberGuardians(member.guardians).find((item) => item.mobile);
  return guardian ? { mobile: guardian.mobile, via: guardian } : { mobile: null, via: null };
}
