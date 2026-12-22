import { panic } from "better-result";
import { and, eq, notInArray } from "drizzle-orm";

import { templates } from "@/api/db/schema";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  libraryActor,
  type LibraryFixture,
} from "@/api/tests/helpers/library-rls-actor";

type ExpectedTemplate = {
  name: string;
  fileName: string;
  fieldCount: number;
};

/** The organization's new templates and their stored files, as one creation
 *  leaves them. */
export const withTemplateCreation = async (
  fixture: LibraryFixture,
  run: (
    scenario: ReturnType<typeof libraryActor> & {
      store: FakeS3;
      read: () => Promise<unknown>;
      creates: (expected: ExpectedTemplate) => {
        before: unknown;
        created: (id: string) => unknown;
        createdResponse: {
          idKey: "id";
          expected: (id: string) => unknown;
          readStoredSizeBytes: (id: string) => Promise<number>;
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
  const inOrganization = eq(templates.organizationId, organizationId);
  const seeded = await testDb
    .select({ id: templates.id })
    .from(templates)
    .where(inOrganization);
  const seededIds = seeded.map(({ id }) => id);
  const store = startFakeS3();
  const storedSize = (s3Key: string) =>
    [...store.objects].find(([id]) => id.endsWith(s3Key))?.[1].bytes
      .byteLength ?? panic("Missing stored template file");
  try {
    await run({
      ...actor,
      store,
      read: async () => {
        const saved = await testDb
          .select({
            id: templates.id,
            name: templates.name,
            fileName: templates.fileName,
            fieldCount: templates.fieldCount,
            sizeBytes: templates.sizeBytes,
            s3Key: templates.s3Key,
            createdBy: templates.createdBy,
          })
          .from(templates)
          .where(and(inOrganization, notInArray(templates.id, seededIds)));
        return {
          saved: saved.map(({ s3Key, sizeBytes, ...row }) => ({
            ...row,
            sizeIsOfFile: sizeBytes === storedSize(s3Key),
          })),
          events: await actor.eventsOf(saved.map(({ id }) => id)),
          files: store.objects.size,
        };
      },
      creates: (expected) => {
        const files = store.objects.size;
        return {
          before: { saved: [], events: [], files },
          created: (id) => ({
            saved: [{ id, ...expected, createdBy: userId, sizeIsOfFile: true }],
            events: [{ userId, action: AUDIT_ACTION.CREATE, resourceId: id }],
            files: files + 1,
          }),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({ id, ...expected }),
            readStoredSizeBytes: async (id) => {
              const [row] = await testDb
                .select({ s3Key: templates.s3Key })
                .from(templates)
                .where(eq(templates.id, toSafeId<"template">(id)));
              return storedSize(
                row?.s3Key ?? panic("Missing created template"),
              );
            },
            readStoredTimestamps: async (id) => {
              const [row] = await testDb
                .select({ createdAt: templates.createdAt })
                .from(templates)
                .where(eq(templates.id, toSafeId<"template">(id)));
              return row ?? panic("Missing created template");
            },
          },
          seededIds,
        };
      },
    });
  } finally {
    store.stop();
  }
};
