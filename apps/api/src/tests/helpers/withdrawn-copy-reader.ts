import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { readSavedAddressesOpenedBy } from "@/api/lib/case-law/saved-decision-address-reads";
import type { SavedAddressesReader } from "@/api/lib/case-law/saved-decision-address-reads";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { asTestRaw } from "./test-tool-set";

export const createTestCaseLawReader = (database: () => TestDatabase) =>
  asTestRaw<CaseLawPublicReadDb>(
    async <T>(
      read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ): Promise<T> => await read(asTestRaw(database())),
  );

/** Reads which ids' saved records a decision shows from the test database. */
export const createTestSavedAddressesReader =
  (database: () => TestDatabase): SavedAddressesReader =>
  async (requestedId) =>
    await readSavedAddressesOpenedBy(
      requestedId,
      createTestCaseLawReader(database),
    );

export const createTestWithdrawalCopyReader = (
  database: () => TestDatabase,
) => {
  const reader = createTestCaseLawReader(database);
  return async (options: Parameters<typeof readWithdrawnCopyProjection>[0]) =>
    await readWithdrawnCopyProjection({ ...options, caseLawDb: reader });
};
