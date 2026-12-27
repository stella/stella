import {
  type EntityWorkflow,
  withEntityWorkflow,
} from "@/api/tests/helpers/entity-workflow";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/** The part of the shared RLS fixture that a member's own writes need. */
export type ActorFixture = {
  testDb: TestDatabase;
  ids: Pick<TestIds, "orgA" | "userA1" | "wsA1">;
};

/** A member of a Postgres organization, in the shape of the RLS fixture. */
export const withPostgresActor = async (
  databaseUrl: string,
  run: (fixture: ActorFixture, matter: EntityWorkflow) => Promise<void>,
) =>
  await withEntityWorkflow(databaseUrl, async (matter) => {
    await run(
      {
        testDb: asTestRaw<TestDatabase>(matter.database),
        ids: {
          orgA: matter.organizationId,
          userA1: matter.userId,
          wsA1: matter.workspaceId,
        },
      },
      matter,
    );
  });
