import { panic, Result } from "better-result";
import { timingSafeEqual } from "node:crypto";
import * as v from "valibot";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { MAX_PACKAGE_BYTES } from "../../src/features/matter-import/migration-package";
import {
  type JobAction,
  jobAction,
  MIGRATION_PATH,
  UPLOAD_TOTAL_MS,
  WORKER_REFUSAL,
} from "../../src/features/matter-import/worker-contract";
import { gatewaySettings } from "./env";
import { digest, type FailureKind, MigrationError, type Queue } from "./queue";

const respond = (status: number, data?: unknown) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
  });

const control = (queue: Queue, owner: string, command: JobAction) => {
  if (command.action === "history") {
    return true;
  }
  const job = queue.history(owner).find((row) => row.id === command.id);
  if (!job) {
    return false;
  }
  switch (command.action) {
    case "pause":
      if (job.state !== "running" && job.state !== "queued") {
        return false;
      }
      queue.pause(job.id);
      return true;
    case "resume":
      if (
        job.pending !== null ||
        (job.state !== "paused" && job.state !== "review")
      ) {
        return false;
      }
      queue.resume(job.id);
      return true;
    case "retry":
      if (
        job.state !== "review" ||
        job.pending !== command.position ||
        job.reason === "expired"
      ) {
        return false;
      }
      queue.retry(job.id, command.position);
      return true;
    case "archive":
      return queue.requestArchive(owner, job.id);
    default:
      command satisfies never;
      return panic("Unknown migration command");
  }
};

// Ends before the browser gives up, so a stalled upload still gets an answer.
const RECEIVE_MS = UPLOAD_TOTAL_MS - 60 * 1000;

/** The whole body, or null when it stops short or outlasts the limit. */
const receive = async (request: Request, length: number, limitMs: number) => {
  const reader = request.body?.getReader();
  if (!reader) {
    return null;
  }
  // Cancelling settles a pending read as the end of the body.
  const timer = setTimeout(async () => {
    await Result.tryPromise(async () => await reader.cancel());
  }, limitMs);
  try {
    const chunks: Uint8Array[] = [];
    let received = 0;
    let next = await reader.read();
    while (!next.done) {
      chunks.push(next.value);
      received += next.value.byteLength;
      next = await reader.read();
    }
    return received === length ? new Uint8Array(Buffer.concat(chunks)) : null;
  } finally {
    clearTimeout(timer);
  }
};

const submissionRefusal = (kind: FailureKind | undefined) => {
  switch (kind) {
    case "package":
    case "matters":
    case "client":
      return WORKER_REFUSAL.package;
    case "account":
      return WORKER_REFUSAL.account;
    case undefined:
      return WORKER_REFUSAL.unavailable;
    default:
      kind satisfies never;
      return panic("Unknown submission failure");
  }
};

type GatewayOptions = {
  code: string;
  origin: string;
  queue: Queue;
  owner: string;
  organizationId: string;
  enqueue: (archive: Uint8Array) => Promise<void>;
  receiveMs?: number;
};

export const gateway = ({
  code,
  origin,
  queue,
  owner,
  organizationId,
  enqueue,
  receiveMs = RECEIVE_MS,
}: GatewayOptions) => {
  const authorization = Buffer.from(digest(`Bearer ${code}`));
  let accepting = false;
  /** `liftIdleLimit` runs once a whole ZIP has arrived, before its check. */
  return async (request: Request, liftIdleLimit?: () => void) => {
    if (new URL(request.url).pathname !== MIGRATION_PATH) {
      return respond(404);
    }
    if (request.method === "HEAD") {
      return new Response(null, {
        status: 204,
        headers: { "X-Stella-Migrations": "1", "Cache-Control": "no-store" },
      });
    }
    if (
      request.method !== "POST" ||
      request.headers.get("origin") !== origin ||
      request.headers.get("X-Stella-Organization") !== organizationId ||
      !timingSafeEqual(
        authorization,
        Buffer.from(digest(request.headers.get("authorization") ?? "")),
      )
    ) {
      return respond(WORKER_REFUSAL.access);
    }
    const length = Number(request.headers.get("Content-Length"));
    if (!Number.isSafeInteger(length) || length < 1) {
      return respond(411);
    }
    const type = request.headers.get("Content-Type");
    if (type === "application/zip") {
      if (length > MAX_PACKAGE_BYTES) {
        return respond(WORKER_REFUSAL.tooLarge);
      }
      if (accepting) {
        return respond(WORKER_REFUSAL.conflict);
      }
      accepting = true;
      try {
        const result = await Result.tryPromise(async () => {
          const archive = await receive(request, length, receiveMs);
          if (!archive) {
            return "incomplete";
          }
          liftIdleLimit?.();
          await enqueue(archive);
          return "queued";
        });
        if (result.isErr()) {
          const { cause } = result.error;
          return respond(
            submissionRefusal(
              cause instanceof MigrationError ? cause.kind : undefined,
            ),
          );
        }
        if (result.value === "incomplete") {
          return respond(408);
        }
      } finally {
        accepting = false;
      }
    } else if (type === "application/json" && length <= 1024) {
      const command = await Result.tryPromise(async () =>
        v.parse(jobAction, await request.json()),
      );
      if (command.isErr() || !control(queue, owner, command.value)) {
        return respond(WORKER_REFUSAL.conflict);
      }
    } else {
      return respond(415);
    }
    return respond(200, queue.history(owner));
  };
};

type ArchiveOptions = {
  queue: Queue;
  owner: string;
  signal: AbortSignal;
  archive: (id: string) => Promise<void>;
  read: (
    capability: string,
    input: Record<string, unknown>,
  ) => Promise<unknown>;
};

const archivedIds = async (read: ArchiveOptions["read"]) => {
  const result = await read("matters.list", {
    query: { status: WORKSPACE_STATUS.archived },
  });
  const { workspaces } = v.parse(
    v.object({ workspaces: v.array(v.object({ id: v.string() })) }),
    result,
  );
  return new Set(workspaces.map((m) => m.id));
};

export const processArchives = async ({
  queue,
  owner,
  archive,
  read,
  signal,
}: ArchiveOptions) => {
  const stopped = () => signal.aborted;
  while (!stopped()) {
    const next = queue.nextArchive(owner);
    if (!next) {
      return;
    }
    const { job } = next;
    const result = await Result.tryPromise(async () => {
      let archived = await archivedIds(read);
      for (const { destination } of queue.toArchive(owner, job)) {
        if (signal.aborted) {
          return;
        }
        if (!archived.has(destination)) {
          const outcome = await Result.tryPromise(
            async () => await archive(destination),
          );
          if (outcome.isErr()) {
            archived = await archivedIds(read);
            if (!archived.has(destination)) {
              throw outcome.error;
            }
          }
        }
        queue.markArchived(job, destination);
      }
    });
    if (result.isErr()) {
      queue.endArchive(job, "review");
      break;
    }
    queue.endArchive(job, signal.aborted ? "queued" : "archived");
  }
};

type ServiceOptions = Omit<GatewayOptions, "code" | "origin"> &
  Omit<ArchiveOptions, "signal"> & {
    work: (signal: AbortSignal) => Promise<number>;
  };

export const serveMigrations = async (options: ServiceOptions) => {
  const { port, origin, code } = gatewaySettings();
  if (options.queue.hasOtherOwner(options.owner)) {
    throw new MigrationError({
      message: "Use a separate queue directory for each import credential.",
    });
  }
  const abort = new AbortController();
  const handle = gateway({ ...options, origin, code });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: MAX_PACKAGE_BYTES,
    idleTimeout: 120,
    fetch: async (request, bun) =>
      abort.signal.aborted
        ? respond(WORKER_REFUSAL.unavailable)
        : await handle(request, () => bun.timeout(request, 0)),
    error: () => respond(500),
  });
  const stop = () => abort.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    while (!abort.signal.aborted) {
      await options.work(abort.signal);
      await processArchives({ ...options, signal: abort.signal });
      await Bun.sleep(2000);
    }
  } finally {
    await server.stop(true);
  }
  return { stopped: true };
};
