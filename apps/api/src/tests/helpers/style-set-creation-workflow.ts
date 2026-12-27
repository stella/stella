import { panic } from "better-result";
import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import { styleSets } from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import * as cleanup from "@/api/lib/style-set-package-cleanup-queue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  libraryActor,
  type LibraryFixture,
} from "@/api/tests/helpers/library-rls-actor";

/** The organization's style sets and their stored packages, as one creation
 *  leaves them. */
export const withStyleSetCreation = async (
  fixture: LibraryFixture,
  run: (
    scenario: ReturnType<typeof libraryActor> & {
      creates: (name: string) => {
        read: () => Promise<unknown>;
        before: unknown;
        created: (id: string) => unknown;
        createdResponse: {
          idKey: "id";
          expected: (id: string) => unknown;
          createdAtKey: "updatedAt";
          readStoredTimestamps: (id: string) => Promise<{ createdAt: Date }>;
        };
        seededIds: readonly string[];
      };
    },
  ) => Promise<void>,
) => {
  const { testDb } = fixture;
  const actor = libraryActor(fixture);
  const { organizationId, userId } = actor;
  const store = startFakeS3();
  // The abandoned-package job is scheduled before the write; no worker runs.
  const enqueue = spyOn(
    cleanup,
    "enqueueStyleSetPackageCleanup",
  ).mockImplementation(
    committedEnqueue(
      "enqueueStyleSetPackageCleanup",
      async () => await Promise.resolve(),
    ),
  );
  try {
    await run({
      ...actor,
      creates: (name) => ({
        read: async () => {
          const saved = await testDb
            .select({
              id: styleSets.id,
              name: styleSets.name,
              fileName: styleSets.fileName,
              createdBy: styleSets.createdBy,
            })
            .from(styleSets)
            .where(eq(styleSets.organizationId, organizationId));
          return {
            saved,
            events: await actor.eventsOf(saved.map(({ id }) => id)),
            files: store.objects.size,
          };
        },
        before: { saved: [], events: [], files: 0 },
        created: (id) => ({
          saved: [{ id, name, fileName: `${name}.docx`, createdBy: userId }],
          events: [{ userId, action: AUDIT_ACTION.CREATE, resourceId: id }],
          files: 1,
        }),
        createdResponse: {
          idKey: "id",
          expected: (id) => ({ id, name }),
          // The answer names a new set's time as its last change.
          createdAtKey: "updatedAt",
          readStoredTimestamps: async (id) => {
            const [row] = await testDb
              .select({ createdAt: styleSets.updatedAt })
              .from(styleSets)
              .where(eq(styleSets.id, toSafeId<"styleSet">(id)));
            return row ?? panic("Missing created style set");
          },
        },
        seededIds: [],
      }),
    });
  } finally {
    enqueue.mockRestore();
    store.stop();
  }
};
