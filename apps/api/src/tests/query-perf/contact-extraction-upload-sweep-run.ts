import { sql } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import { contactExtractionUploads } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { createSweepContactExtractionUploadsTask } from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const USER_ID = toSafeId<"user">("01990000-00e8-7000-8000-000000000001");
const NOW = new Date("2026-12-18T00:00:00Z");
const EXPIRED_UPLOADS = 25;

/** 25 expired uploads beside 1,000 and 10,000 that have not expired yet. */
export const measureContactExtractionUploadSweepHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const organizationId = mintAuthProviderId<"organization">();
  await db
    .insert(user)
    .values({
      email: "contact-extraction-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "Contact extraction measurement",
    })
    .onConflictDoNothing();
  await db.insert(organization).values({
    createdAt: NOW,
    id: organizationId,
    name: "Contact extraction measurement",
    slug: organizationId,
  });
  const insertUploads = async (count: number, expiresAt: Date) => {
    await db.execute(sql`INSERT INTO contact_extraction_uploads
      (id, organization_id, user_id, declared_name, declared_mime, declared_size, declared_sha256, expires_at)
      SELECT gen_random_uuid(), ${organizationId}, ${USER_ID}, 'source.docx', 'application/octet-stream', 1, repeat('a', 64), ${expiresAt.toISOString()}::timestamptz
      FROM generate_series(1, ${count}::integer)`);
  };
  const task = createSweepContactExtractionUploadsTask({
    deleteObject: async () => await Promise.resolve(undefined),
  });
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await db.delete(contactExtractionUploads).where(sql`true`);
    // db-await-in-loop: uploads the run must not walk.
    await insertUploads(history, new Date(NOW.getTime() + 60_000));
    // db-await-in-loop: the same expired uploads are present at both history sizes.
    await insertUploads(
      EXPIRED_UPLOADS,
      new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
    );
    // db-await-in-loop: each scenario gets current statistics before its run.
    await db.execute(sql`ANALYZE contact_extraction_uploads`);
    // db-await-in-loop: one measured run per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "contact extraction upload sweep",
        task,
        now: NOW,
      })),
    });
  }
  return measurements;
};
