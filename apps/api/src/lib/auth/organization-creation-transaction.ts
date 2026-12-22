import type { Transaction } from "@/api/db/types";
import { contextStore } from "@/api/lib/async-context/context-stores";

const creationTransaction = contextStore<Transaction>(
  "auth.organization-creation-transaction",
);

/** Lifecycle hooks share the owner transaction that inserts the organization. */
export const currentOrganizationCreationTransaction = ():
  Transaction | undefined => creationTransaction.getStore();

export const withOrganizationCreationTransaction = async <T>(
  tx: Transaction,
  run: () => Promise<T>,
) => await creationTransaction.run(tx, run);
