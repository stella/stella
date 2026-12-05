import {
  assembleCaseLawCoverageAnswer,
  type CaseLawCoverageReadDb,
  createCoverageCompletenessReader,
  loadCaseLawCoverage,
} from "@/api/handlers/case-law/decisions/coverage";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type SnapshotQueries = Parameters<typeof createCoverageCompletenessReader>[1];
type TestReaders = {
  [K in keyof SnapshotQueries]: (
    sources: Parameters<SnapshotQueries[K]>[1],
  ) => ReturnType<SnapshotQueries[K]>;
};
type TestLoad = Omit<
  Parameters<typeof loadCaseLawCoverage>[0],
  "readCompleteness"
> &
  TestReaders;
export type TestCoverageAssembly = Omit<
  Parameters<typeof assembleCaseLawCoverageAnswer>[0],
  "load"
> & {
  load: Omit<TestLoad, "onPartialFailure">;
};

const mockSnapshot: CaseLawCoverageReadDb = async (read) =>
  await read(
    asTestRaw<CaseLawPublicReadTransaction>({
      execute: async () => [{ statement_timeout: "0", lock_timeout: "0" }],
    }),
  );

const withSnapshot = <T extends TestReaders>(
  { readYearCompleteness, readCensus, ...load }: T,
  db: CaseLawCoverageReadDb,
) => ({
  ...load,
  readCompleteness: createCoverageCompletenessReader(db, {
    readYearCompleteness: async (_tx, sources) =>
      await readYearCompleteness(sources),
    readCensus: async (_tx, sources) => await readCensus(sources),
  }),
});

export const loadCoverageWithTestReaders = async (load: TestLoad) =>
  await loadCaseLawCoverage(withSnapshot(load, mockSnapshot));

export const assembleCoverageWithTestReaders = async (
  { load, ...assembly }: TestCoverageAssembly,
  db = mockSnapshot,
) =>
  await assembleCaseLawCoverageAnswer({
    ...assembly,
    load: withSnapshot(load, db),
  });
