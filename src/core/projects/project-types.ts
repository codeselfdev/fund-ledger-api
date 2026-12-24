/** Every project type the API accepts. Keep in step with the Prisma ProjectType enum. */
export const PROJECT_TYPES = ["fund_shares", "accounting", "billing", "construction", "payroll_pf", "institute", "land_development"] as const;
export type ProjectTypeKey = typeof PROJECT_TYPES[number];

/**
 * Project types that run on the Fund / Shares ledger: members with shares, dues,
 * deposits, expenses, income and accounts. Land development adds its own stages,
 * share sales and documents on top of that ledger.
 */
export const FUND_ENGINE_PROJECT_TYPES = ["fund_shares", "land_development"] as const;
export type FundEngineProjectType = typeof FUND_ENGINE_PROJECT_TYPES[number];

export function usesFundEngine(projectType: string | null | undefined): projectType is FundEngineProjectType {
  return (FUND_ENGINE_PROJECT_TYPES as readonly string[]).includes(projectType ?? "");
}

/** Creating land development projects waits for the migration and app release. */
export function landDevelopmentEnabled() {
  return process.env.LAND_DEVELOPMENT_ENABLED === "true";
}
