import { Result } from "better-result";
import * as v from "valibot";

import { readMigrationPackage } from "../../src/features/matter-import/migration-package";
import type { MigrationPackage } from "../../src/features/matter-import/migration-package";
import { planMatters } from "./plan";
import { digest, MigrationError, type Queue, replayElapsed } from "./queue";
import type * as api from "./writes";

type Client = Pick<
  typeof api,
  "createMatter" | "writeLinked" | "readCapability" | "validateCapabilities"
>;
type WorkClient = Client & { signal?: AbortSignal };
type Job = ReturnType<Queue["payload"]>;

export const decode = async (archive: Uint8Array) => {
  const parsed = await readMigrationPackage(
    new File([Uint8Array.from(archive)], "migration.zip"),
  );
  if (parsed.isErr()) {
    throw new MigrationError({
      message: parsed.error.message,
      kind: "package",
    });
  }
  const source = parsed.value;
  // Avoid assigning a generated reference reserved by a later matter.
  source.matters.sort(
    (a, b) => Number(Boolean(b.reference)) - Number(Boolean(a.reference)),
  );
  return source;
};

export const clientIds = (job: Job) =>
  v.parse(v.array(v.nullable(v.string())), JSON.parse(job.clients));

const executeJob = async ({
  queue,
  job,
  client,
  source,
}: {
  queue: Queue;
  job: Job;
  client: WorkClient;
  source: MigrationPackage;
}) => {
  const { id } = job;
  const { matters, records, files } = source;
  await client.validateCapabilities(records);
  const saved = queue.receipts(id);
  const imported = new Map<string, string>();
  for (const { position, destination } of saved) {
    const matter = matters[position];
    if (matter) {
      imported.set(matter.id, destination);
    }
  }
  const plan = await planMatters({
    matters,
    read: client.readCapability,
    imported,
  });
  if (plan.length !== matters.length) {
    throw new MigrationError({ message: "Incomplete matter plan" });
  }
  const approved = clientIds(job);
  if (
    plan.some(
      (row, i) =>
        row.status === "ready" && (row.clientId ?? null) !== approved[i],
    )
  ) {
    throw new MigrationError({
      message: "Client assignment changed after submission",
      kind: "client",
    });
  }
  const documents = new Map(files.map((file) => [file.name, file]));
  const progress = queue.status(id);
  if (
    !progress ||
    progress.completed !== saved.length ||
    progress.total !== plan.length + records.length
  ) {
    throw new MigrationError({ message: "Inconsistent job progress" });
  }
  if (replayElapsed(progress.started, Date.now())) {
    throw new MigrationError({
      message:
        "Replay window elapsed. Verify the destination before confirming.",
    });
  }
  for (let position = saved.length; position < progress.total; position++) {
    if (client.signal?.aborted) {
      return;
    }
    const key = digest(JSON.stringify([id, position]));
    const row = plan[position];
    if (row?.status === "ready") {
      if (!queue.begin(id, position)) {
        return;
      }
      const destination = await client.createMatter(
        {
          name: row.name,
          ...(row.reference && { reference: row.reference }),
          ...(row.clientId && { clientId: row.clientId }),
        },
        key,
      );
      queue.finishMatter(id, position, destination);
      imported.set(row.sourceId, destination);
      continue;
    }
    const item = records[position - plan.length];
    const workspaceId = item && imported.get(item.matterId);
    if (!item || !workspaceId) {
      throw new MigrationError({ message: "Missing matter receipt" });
    }
    if (!queue.begin(id, position)) {
      return;
    }
    const destination = await client.writeLinked({
      item,
      workspaceId,
      key,
      file: item.kind === "document" ? documents.get(item.fileName) : undefined,
      partialId:
        position === saved.length ? (progress.partial ?? undefined) : undefined,
      checkpoint: (partial) => queue.checkpoint(id, partial),
    });
    queue.finish(id, position, destination);
  }
};

export const drain = async (
  queue: Queue,
  owner: string,
  client: WorkClient,
) => {
  queue.recover();
  let failures = 0;
  while (!client.signal?.aborted) {
    const current = queue.next(owner);
    if (!current) {
      break;
    }
    const result = await Result.tryPromise(async () => {
      const source = await decode(current.archive);
      await executeJob({ queue, job: current, client, source });
    });
    if (result.isErr()) {
      failures++;
      const { cause } = result.error;
      queue.hold(
        current.id,
        cause instanceof MigrationError
          ? cause.message
          : "Check the package, credential and server response before resuming",
        cause instanceof MigrationError ? cause.kind : undefined,
      );
      break;
    }
  }
  if (client.signal?.aborted) {
    queue.recover();
  }
  return failures;
};
