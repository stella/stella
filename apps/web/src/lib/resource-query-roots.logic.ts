export const agentSkillsQueryRoot = () => ["skills"] as const;

export const catalogueQueryRoot = () => ["catalogue"] as const;

export const contactsQueryRoot = () => ["contacts"] as const;

export const mcpQueryRoot = () => ["mcp"] as const;

export const organizationQueryRoot = () => ["organization"] as const;
export const organizationListKey = (userId: string) => [
  ...organizationQueryRoot(),
  "list",
  userId,
];

export const organizationSettingsQueryRoot = () =>
  ["organization-settings"] as const;

/** An organization's issuer profiles, their pages and their logos. */
export const sellerProfilesQueryRoot = (organizationId: string) =>
  ["seller-profiles", organizationId] as const;

/** Every matter's code lists, each of which also lists the team's codes. */
export const allBillingCodesQueryRoot = () => ["billingCodes"] as const;

export const billingCodesQueryRoot = (workspaceId: string) =>
  [...allBillingCodesQueryRoot(), workspaceId] as const;

/** Every matter's correspondence, for changes that reach across matters. */
export const allCorrespondenceQueryRoot = () => ["correspondence"] as const;

export const correspondenceQueryRoot = (workspaceId: string) =>
  [...allCorrespondenceQueryRoot(), workspaceId] as const;

export const allExpensesQueryRoot = () => ["expenses"] as const;

export const expensesQueryRoot = (workspaceId: string) =>
  [...allExpensesQueryRoot(), workspaceId] as const;

export const allInvoicesQueryRoot = () => ["invoices"] as const;

export const invoicesQueryRoot = (workspaceId: string) =>
  [...allInvoicesQueryRoot(), workspaceId] as const;

export const legalListsQueryRoot = (workspaceId: string) =>
  ["legal-lists", workspaceId] as const;

export const propertiesQueryRoot = (workspaceId: string) =>
  ["properties", workspaceId] as const;

/** Every matter's rates; a team or client card can price any of them. */
export const allRatesQueryRoot = () => ["rates"] as const;

export const ratesQueryRoot = (workspaceId: string) =>
  [...allRatesQueryRoot(), workspaceId] as const;

export const tasksQueryRoot = (workspaceId: string) =>
  ["tasks", workspaceId] as const;

export const allTimeEntriesQueryRoot = () => ["timeEntries"] as const;

export const timeEntriesQueryRoot = (workspaceId: string) =>
  [...allTimeEntriesQueryRoot(), workspaceId] as const;

export const anonymizationAllowlistQueryRoot = () =>
  ["anonymization-allowlist"] as const;

export const workspaceAnonymizationAllowlistQueryRoot = (workspaceId: string) =>
  [...anonymizationAllowlistQueryRoot(), workspaceId] as const;

export const workspaceAnonymizationTermsQueryRoot = (workspaceId: string) =>
  ["anonymization-terms", workspaceId] as const;

export const workspaceContactsQueryRoot = (workspaceId: string) =>
  ["workspace-contacts", workspaceId] as const;

export const workspaceMembersQueryRoot = (workspaceId: string) =>
  ["workspace-members", workspaceId] as const;
