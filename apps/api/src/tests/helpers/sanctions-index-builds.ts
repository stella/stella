import { readSanctionsFreshness } from "@/api/lib/lists/sanctions/freshness";
import type { SanctionsReadDb } from "@/api/lib/lists/sanctions/read-db";
import type { SanctionsIndexCache } from "@/api/lib/lists/sanctions/screening-index";

type ActiveIndexPropsOptions = {
  db: SanctionsReadDb;
  now: Date;
};

/** Every list's active-edition cache props, as a screening reads them. */
export const activeSanctionsIndexProps = async ({
  db,
  now,
}: ActiveIndexPropsOptions) =>
  (await readSanctionsFreshness({ db, now })).flatMap(
    ({ source, edition, lastSuccessfulVerifiedAt }) =>
      edition === null || lastSuccessfulVerifiedAt === null
        ? []
        : [
            {
              db,
              source,
              edition,
              verifiedAt: lastSuccessfulVerifiedAt.toISOString(),
            },
          ],
  );

/**
 * Wait for the process's build of every list's active edition, starting the
 * builds no screening has started: a warm process, as tests screen against.
 */
export const settleSanctionsIndexBuilds = async (
  indexCache: SanctionsIndexCache,
  options: ActiveIndexPropsOptions,
) =>
  await Promise.all(
    (await activeSanctionsIndexProps(options)).map(
      async (props) => await indexCache.getEdition(props),
    ),
  );
