import { z } from "zod";

/**
 * Format characters that ride along when a number is copied from a bank app, SMS or PDF: direction marks,
 * zero-width spaces, word joiners, the byte-order mark and soft hyphens. They are invisible but end up in
 * labels (an account shown as "· 645" instead of "· 1645"). Zero-width joiners stay in names, where Bangla
 * spelling can need them; an account number has no use for either.
 */
const INVISIBLE_TEXT = /[\u00AD\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const INVISIBLE_IN_NUMBER = /[\u200C\u200D]/g;

export function visibleText(value: string) {
  return value.replace(INVISIBLE_TEXT, "");
}

export function visibleAccountNumber(value: string) {
  return visibleText(value).replace(INVISIBLE_IN_NUMBER, "");
}

const visible = <T extends z.ZodTypeAny>(schema: T, clean: (value: string) => string = visibleText) =>
  z.preprocess(value => typeof value === "string" ? clean(value) : value, schema);

const accountFields = {
  is_default: z.boolean().optional(),
  opening_balance: z.number().int().min(0).max(2_147_483_647).optional()
};
const accountLabel = visible(z.string().trim().min(2, "Account label needs at least 2 characters").max(64));
const bankNameField = visible(z.string({ required_error: "Bank name is required" }).trim().min(2, "Bank name needs at least 2 characters").max(120));
const accountHolderField = visible(z.string({ required_error: "Account name is required" }).trim().min(2, "Account name needs at least 2 characters").max(120));
const accountNumberField = visible(z.string({ required_error: "Account number is required" }).trim().min(1, "Account number is required").max(64), visibleAccountNumber);
const branchNameField = visible(z.string({ required_error: "Branch name is required" }).trim().min(2, "Branch name needs at least 2 characters").max(120));

/** The label a bank account gets when nobody names it: bank, branch and the last four digits. */
export function suggestedBankAccountName(bank: { bank_name: string; branch_name: string; account_number: string }) {
  return `${bank.bank_name} · ${bank.branch_name}`.slice(0, 55) + ` · ${bank.account_number.slice(-4)}`;
}

// Cash ignores bank-only fields; bank details are mandatory for every new bank account.
export const accountSetupInputSchema = z.discriminatedUnion("type", [
  z.object({ ...accountFields, name: accountLabel, type: z.literal("cash") }),
  z.object({
    ...accountFields,
    name: accountLabel.optional(),
    type: z.literal("bank"),
    bank_name: bankNameField,
    account_name: accountHolderField,
    account_number: accountNumberField,
    branch_name: branchNameField
  })
]).transform(input => input.type === "bank"
  ? { ...input, name: input.name ?? suggestedBankAccountName(input) }
  : input);

/**
 * Editing an account after it was created: its label, its bank details, or making it the default.
 * `name: null` goes back to the suggested label. An account stops being the default only when another one
 * takes over, so `is_default` accepts only true. Balances are never edited here.
 */
export const accountUpdateInputSchema = z.object({
  name: accountLabel.nullable().optional(),
  is_default: z.literal(true).optional(),
  bank_name: bankNameField.optional(),
  account_name: accountHolderField.optional(),
  account_number: accountNumberField.optional(),
  branch_name: branchNameField.optional()
}).strict().refine(input => Object.values(input).some(value => value !== undefined), { message: "Choose something to change" });

export function accountBankData(input: z.infer<typeof accountSetupInputSchema>) {
  return input.type === "bank"
    ? { bankName: input.bank_name, accountName: input.account_name, accountNumber: input.account_number, branchName: input.branch_name }
    : { bankName: null, accountName: null, accountNumber: null, branchName: null };
}
