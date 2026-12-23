import { isDataBoxMessageMimeType } from "@stll/api-contract/data-box";
import { isEmailMimeType } from "@stll/api-contract/mime-types";
import { REALTIME_EVENT_TYPE } from "@stll/api-contract/realtime-events";

import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerContext } from "@/api/lib/bullmq-queue";
import {
  fileUploadedMail,
  retireUploadedMailSource,
} from "@/api/lib/email/inbound/upload";
import {
  UPLOADED_MAIL_QUEUE_NAME,
  type UploadedMailJobData,
} from "@/api/lib/email/inbound/upload-enqueue";
import { createFileKey } from "@/api/lib/file-key";
import { readTenantStoredFile } from "@/api/lib/file-scan/stored-file";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createBullMqConnection } from "@/api/lib/redis-client";
import {
  brandPersistedEntityId,
  brandPersistedOrganizationId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { broadcast } from "@/api/lib/sse";

const FILING_FAILED_SINK = failureSink({
  event: "correspondence.upload.filing_failed",
  expected: [],
});

type FileDatabase = Parameters<typeof fileUploadedMail>[0]["database"];

type ProcessUploadedMailJobOptions = {
  data: UploadedMailJobData;
  database: FileDatabase;
  readFile?: typeof readTenantStoredFile;
  fileMail?: typeof fileUploadedMail;
  retireMail?: typeof retireUploadedMailSource;
  broadcastEvent?: typeof broadcast;
};

/**
 * One correspondence reconciliation attempt. Other channels retire stale
 * source metadata without reading file bytes. Database or object failures reject, so
 * BullMQ retries with backoff; the file's unique record makes a retry after an
 * uncertain commit converge as a duplicate. A permanent refusal is a terminal
 * skip.
 */
export const processUploadedMailJob = async ({
  data,
  database,
  readFile = readTenantStoredFile,
  fileMail = fileUploadedMail,
  retireMail = retireUploadedMailSource,
  broadcastEvent = broadcast,
}: ProcessUploadedMailJobOptions) => {
  const scope = {
    organizationId: brandPersistedOrganizationId(data.organizationId),
    workspaceId: brandPersistedWorkspaceId(data.workspaceId),
    entityId: brandPersistedEntityId(data.entityId),
  };
  if (
    !isEmailMimeType(data.mimeType) &&
    !isDataBoxMessageMimeType(data.mimeType)
  ) {
    const retired = await retireMail({
      database,
      scope,
      sourceFileId: data.sourceFileId,
    });
    if (retired.isErr()) {
      throw retired.error;
    }
    return retired.value;
  }
  const stored = await readFile({
    key: createFileKey({
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      fileId: data.sourceFileId,
      mimeType: data.storageMimeType,
    }),
    mimeType: data.mimeType,
    scope: {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
    },
    signal: AbortSignal.timeout(LIMITS.documentProcessingObjectReadTimeoutMs),
  });
  const filed = await fileMail({
    bytes: stored.bytes,
    sourceFileId: data.sourceFileId,
    mimeType: data.mimeType,
    scope,
    database,
  });
  if (filed.isErr()) {
    throw filed.error;
  }
  // A duplicate can refresh a replaced file or finish a retry after a lost
  // commit acknowledgement. Readers re-fetch under their own permissions.
  if (filed.value.status !== "skipped") {
    broadcastEvent(scope.workspaceId, {
      type: REALTIME_EVENT_TYPE.CORRESPONDENCE_CHANGED,
    });
  }
  return filed.value;
};

type FailedUploadedMailJob = {
  attemptsMade: number;
  opts: { attempts?: number | undefined };
  data: Pick<UploadedMailJobData, "entityId">;
};

/**
 * Every failed attempt is observed and graded by its cause; an exhausted job
 * is a sustained episode, which raises a transient failure's severity.
 */
export const reportUploadedMailJobFailure = ({
  job,
  error,
  observe = observeFailure,
}: {
  job: FailedUploadedMailJob | undefined;
  error: unknown;
  observe?: typeof observeFailure;
}) => {
  const ctx = {
    queue: UPLOADED_MAIL_QUEUE_NAME,
    entityId: job?.data.entityId ?? "unknown",
  };
  if (job !== undefined && job.attemptsMade < (job.opts.attempts ?? 1)) {
    observe(error, { sink: FILING_FAILED_SINK, ctx });
    return "retrying" as const;
  }
  observe(error, { sink: FILING_FAILED_SINK, ctx, escalation: "sustained" });
  return "exhausted" as const;
};

export const initUploadedMailCorrespondenceWorker = ({
  db,
}: BullMqWorkerContext) => {
  const workerConnection = createBullMqConnection({
    storeClass: "durable-coordination",
  });
  const worker = new BullMqWorker<UploadedMailJobData>(
    UPLOADED_MAIL_QUEUE_NAME,
    async (job) => {
      await processUploadedMailJob({ data: job.data, database: db });
    },
    {
      errorLog: { event: "uploaded_mail_correspondence.worker_error" },
      connection: workerConnection,
    },
  );

  worker.on("failed", (job, error) => {
    reportUploadedMailJobFailure({ job, error });
  });

  return {
    queues: [UPLOADED_MAIL_QUEUE_NAME] as const,
    close: async () => {
      await worker.close();
    },
  };
};
