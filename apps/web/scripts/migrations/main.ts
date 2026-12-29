import { Result } from "better-result";
import { mkdirSync, statSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import {
  STELLA_API_KEY,
  STELLA_SERVER_URL,
} from "../../../../packages/cli/src/env";
import { withGenerationLock } from "../../../../packages/scripts/src/generation-lock";
import { MAX_PACKAGE_BYTES } from "../../src/features/matter-import/migration-package";
import { serveMigrations } from "./gateway";
import { planMatters, verifyMatter } from "./plan";
import { digest, jobId, MigrationError, openQueue, type Queue } from "./queue";
import { clientIds, decode, drain } from "./worker";
import {
  archiveMatter,
  createMatter,
  getIdentity,
  readCapability,
  validateCapabilities,
  writeLinked,
} from "./writes";

const usage =
  "Expected <private-directory> submit <organization-id> <zip> | serve <organization-id> | work | status <job> | pause <job> | resume <job> | retry <job> <pending> | confirm <job> <pending> <destination-id>";

const identity = async () => {
  if (!STELLA_SERVER_URL || !STELLA_API_KEY) {
    throw new MigrationError({
      message: "Set STELLA_SERVER_URL and STELLA_API_KEY",
    });
  }
  const { organizationId } = await getIdentity();
  if (!organizationId) {
    throw new MigrationError({ message: "Unknown organization" });
  }
  const owner = digest(
    JSON.stringify([STELLA_SERVER_URL, organizationId, STELLA_API_KEY]),
  );
  return { owner, organizationId };
};

const submit = async (
  queue: Queue,
  organization: string,
  archivePath: string,
) => {
  const { owner, organizationId } = await identity();
  if (organization !== organizationId) {
    throw new MigrationError({
      message: "Organization does not match the credential",
    });
  }
  const file = Bun.file(archivePath);
  if (file.size > MAX_PACKAGE_BYTES) {
    throw new MigrationError({ message: "Package too large" });
  }
  return await enqueue(queue, owner, await file.bytes());
};

const enqueue = async (queue: Queue, owner: string, archive: Uint8Array) => {
  const existing = queue.status(jobId(owner, archive));
  if (existing) {
    return existing;
  }
  const { matters, records } = await decode(archive);
  await validateCapabilities(records);
  const plan = await planMatters({
    matters,
    read: readCapability,
    imported: new Map(),
  });
  return queue.status(
    queue.submit({
      owner,
      archive,
      total: matters.length + records.length,
      clients: plan.map((row) =>
        row.status === "ready" ? (row.clientId ?? null) : null,
      ),
    }),
  );
};

const run = async (queue: Queue, args: string[]) => {
  const [action, id, index, destination] = args;
  if (action === "serve" && id && args.length === 2) {
    const { owner, organizationId } = await identity();
    if (organizationId !== id) {
      throw new MigrationError({ message: "Worker organization mismatch" });
    }
    return await serveMigrations({
      queue,
      owner,
      organizationId,
      enqueue: async (archive) => {
        await enqueue(queue, owner, archive);
      },
      archive: archiveMatter,
      read: readCapability,
      work: async (signal) =>
        await drain(queue, owner, {
          signal,
          createMatter,
          readCapability,
          validateCapabilities,
          writeLinked,
        }),
    });
  }
  if (action === "work" && args.length === 1) {
    const { owner } = await identity();
    const failures = await drain(queue, owner, {
      createMatter,
      readCapability,
      validateCapabilities,
      writeLinked,
    });
    if (failures) {
      process.exitCode = 1;
    }
    return { failures };
  }
  if (action === "submit" && id && index && args.length === 3) {
    return await submit(queue, id, index);
  }
  if (!id) {
    throw new MigrationError({ message: usage });
  }
  const status = queue.status(id);
  if (!status) {
    throw new MigrationError({ message: "Job not found" });
  }
  if (action === "status") {
    return { ...status, receipts: queue.receipts(id) };
  }
  if (action === "pause") {
    queue.pause(id);
  } else if (action === "resume" && status.pending === null) {
    queue.resume(id);
  } else if (
    status.pending !== null &&
    String(status.pending) === index &&
    ["paused", "review"].includes(status.state)
  ) {
    if (action === "retry" && args.length === 3) {
      queue.retry(id, status.pending);
    } else if (
      action === "confirm" &&
      destination &&
      v.is(v.pipe(v.string(), v.uuid()), destination)
    ) {
      const job = queue.payload(id);
      const { owner } = await identity();
      if (jobId(owner, job.archive) !== id) {
        throw new MigrationError({ message: "Wrong migration credential" });
      }
      const { matters } = await decode(job.archive);
      const matter = matters[status.pending];
      if (matter) {
        await verifyMatter({
          read: readCapability,
          matter,
          clientId: clientIds(job)[status.pending] ?? null,
          destination,
        });
      }
      queue.finish(id, status.pending, destination);
      queue.resume(id);
    } else {
      throw new MigrationError({ message: usage });
    }
  } else {
    throw new MigrationError({
      message: `Check job status and pending step. ${usage}`,
    });
  }
  return queue.status(id);
};

const main = async () => {
  const [directory, ...args] = process.argv.slice(2);
  if (!directory || !args.length) {
    throw new MigrationError({ message: usage });
  }
  process.umask(0o077);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = statSync(directory);
  if (info.mode % 0o100 !== 0 || info.uid !== process.getuid?.()) {
    throw new MigrationError({
      message: "Queue directory must be private and owned by this user",
    });
  }
  const queue = openQueue(path.join(directory, "queue.sqlite"));
  try {
    if (args[0] === "status" || args[0] === "pause" || args[0] === "submit") {
      return await run(queue, args);
    }
    const locked = await withGenerationLock({
      lockPath: path.join(directory, "worker.sqlite"),
      run: async () => await run(queue, args),
      waitTimeoutMs: 0,
    });
    if (locked.isErr()) {
      throw "cause" in locked.error ? locked.error.cause : locked.error;
    }
    return locked.value;
  } finally {
    queue.close();
  }
};

const result = await Result.tryPromise(main);
if (result.isErr()) {
  const { cause } = result.error;
  process.stderr.write(
    `${
      cause instanceof MigrationError
        ? cause.message
        : "Migration command failed. Check the worker lock, package, credentials and server availability."
    }\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`${JSON.stringify(result.value)}\n`);
}
