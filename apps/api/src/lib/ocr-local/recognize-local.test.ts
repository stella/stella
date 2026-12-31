import { S3Client as AwsS3Client } from "@aws-sdk/client-s3";
import { Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import {
  assembleDocumentOcrResult,
  composeDocumentPages,
  validateOcrResult,
} from "@/api/lib/document-processing-ocr-result";
import { DOCUMENT_STRUCTURE_LIMITS } from "@/api/lib/document-understanding/layers";
import { createFileKey } from "@/api/lib/files/utils";
import { LIMITS } from "@/api/lib/limits";
import { recognizePdfTextLocally } from "@/api/lib/ocr-local/recognize-local";
import {
  resetAwsS3ClientForTesting,
  S3ObjectTooLargeError,
  S3PresignError,
  setTenantS3OperationHooksForTesting,
} from "@/api/lib/s3-presign";
import type { S3SigningScope } from "@/api/lib/s3-presign";

/**
 * The classes these pin: the OCR source is read only through the run's
 * organization/workspace scope, and the read itself carries the size limit on
 * untrusted input, so a subprocess is spawned only for a source within it.
 */

type TenantS3Hooks = Parameters<typeof setTenantS3OperationHooksForTesting>[0];
type RunWorker = NonNullable<
  Parameters<typeof recognizePdfTextLocally>[0]["runWorker"]
>;

const organizationId = toSafeId<"organization">("org_ocr");
const workspaceId = toSafeId<"workspace">("ws_ocr");
const runScope = { organizationId, workspaceId } satisfies S3SigningScope;
const sourceKey = createFileKey({
  organizationId,
  workspaceId,
  fileId: "file",
  mimeType: "application/pdf",
});
const SOURCE_BYTES = new TextEncoder().encode("%PDF-1.7 scanned source");
const WORKER_OUTPUT = JSON.stringify({
  pages: [
    {
      width: 100,
      height: 100,
      lines: [{ box: [10, 10, 60, 20], confidence: 0.9, text: "Hello" }],
    },
  ],
});

const client = new AwsS3Client({
  credentials: {
    accessKeyId: "test-access-key",
    secretAccessKey: "test-secret-key",
  },
  region: "us-east-1",
});

const waitForAbort = async (signal: AbortSignal): Promise<never> =>
  await new Promise<never>((_resolve, reject) => {
    signal.addEventListener(
      "abort",
      () =>
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException("Aborted", "AbortError"),
        ),
      { once: true },
    );
  });

type StorageFake = {
  resolvedScopes: { key: string; scope: S3SigningScope }[];
  reads: number;
};

/** A documents bucket holding the source, reached only through the tenant seam. */
const installStorage = ({
  readObject,
}: {
  readObject?: TenantS3Hooks["readObject"];
}): StorageFake => {
  const fake: StorageFake = { resolvedScopes: [], reads: 0 };
  setTenantS3OperationHooksForTesting({
    resolveClient: async ({ key, scope }) => {
      fake.resolvedScopes.push({ key, scope });
      return client;
    },
    readObject: async (readClient, command, signal) => {
      fake.reads += 1;
      return readObject === undefined
        ? SOURCE_BYTES
        : await readObject(readClient, command, signal);
    },
    writeObject: async () => {
      throw new Error("OCR must not write the source");
    },
  });
  return fake;
};

const createWorkerFake = () => {
  const stdins: Uint8Array[] = [];
  const runWorker: RunWorker = async ({ stdin }) => {
    stdins.push(new Uint8Array(await new Response(stdin).arrayBuffer()));
    return Result.ok(WORKER_OUTPUT);
  };
  return { runWorker, stdins };
};

const recognize = async ({
  readPages,
  runWorker,
  scope = runScope,
  signal = new AbortController().signal,
}: {
  readPages?: Parameters<typeof recognizePdfTextLocally>[0]["readPages"];
  runWorker: RunWorker;
  scope?: S3SigningScope;
  signal?: AbortSignal;
}) =>
  await recognizePdfTextLocally({
    // The configuration gate sits before the behavior under test.
    resolveModelDir: () => "/tmp/ocr-models-test-env",
    ...(readPages ? { readPages } : {}),
    runWorker,
    scope,
    signal,
    sourceKey,
  });

afterEach(() => {
  resetAwsS3ClientForTesting();
});

describe("local OCR source reads", () => {
  test("reads the source within the run's scope and recognizes those bytes", async () => {
    const storage = installStorage({});
    const worker = createWorkerFake();

    const result = await recognize({ runWorker: worker.runWorker });

    expect(Result.isOk(result) ? result.value.text : result.error).toBe(
      "Hello",
    );
    expect(worker.stdins).toEqual([SOURCE_BYTES]);
    expect(storage.resolvedScopes).toEqual([
      { key: sourceKey, scope: runScope },
    ]);
  });

  test("refuses a source outside the given scope before resolving credentials", async () => {
    const storage = installStorage({});
    const worker = createWorkerFake();

    const result = await recognize({
      runWorker: worker.runWorker,
      scope: {
        organizationId,
        workspaceId: toSafeId<"workspace">("ws_other"),
      },
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("request_failed");
      expect(result.error.cause).toBeInstanceOf(S3PresignError);
    }
    expect(storage.resolvedScopes).toEqual([]);
    expect(storage.reads).toBe(0);
    expect(worker.stdins).toEqual([]);
  });
});

describe("local OCR size bounds", () => {
  test("asks for no more than the OCR limit, and an object over it never spawns", async () => {
    const limits: number[] = [];
    installStorage({
      readObject: async (_client, _command, { maxBytes }) => {
        limits.push(maxBytes);
        return await Promise.reject(
          new S3ObjectTooLargeError({ maxBytes, message: "Too large" }),
        );
      },
    });
    const worker = createWorkerFake();

    const result = await recognize({ runWorker: worker.runWorker });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("response_too_large");
    }
    expect(limits).toEqual([LIMITS.documentOcrSourceMaxBytes]);
    expect(worker.stdins).toEqual([]);
  });
});

describe("the pages of one result", () => {
  test("a file whose own text was not checked is recognized as a whole", async () => {
    installStorage({});
    const askedFor: string[][] = [];
    const recognized = await recognize({
      readPages: async () => Result.ok(null),
      runWorker: async ({ args }) => {
        askedFor.push((args ?? []).slice(1));
        return Result.ok(WORKER_OUTPUT);
      },
    });

    expect(askedFor).toEqual([[]]);
    expect(recognized.unwrap()).toMatchObject({ pageCount: 1, text: "Hello" });
  });

  test("the file's own text is read for as long as native extraction reads it", async () => {
    installStorage({});
    const limits: number[] = [];
    await recognize({
      readPages: async (_bytes, { timeoutMs }) => {
        limits.push(timeoutMs);
        return Result.ok(null);
      },
      runWorker: createWorkerFake().runWorker,
    });

    expect(limits).toEqual([LIMITS.documentProcessingExtractionTimeoutMs]);
  });

  test("a file has no more pages than its stored structure holds", () => {
    const line = {
      box: [10, 10, 60, 20] as const,
      confidence: 0.9,
      text: "Annex",
    };
    const resultOf = (pageCount: number) =>
      assembleDocumentOcrResult(
        composeDocumentPages(
          Array.from({ length: pageCount }, () => "Own text"),
          [
            {
              pageNumber: 2,
              content: { width: 100, height: 100, lines: [line] },
            },
          ],
        ),
      );
    const most = resultOf(DOCUMENT_STRUCTURE_LIMITS.units);
    expect(validateOcrResult(most)).toBe(most);
    expect(() =>
      validateOcrResult(resultOf(DOCUMENT_STRUCTURE_LIMITS.units + 1)),
    ).toThrow(`up to ${DOCUMENT_STRUCTURE_LIMITS.units} pages`);
  });
});

describe("local OCR cancellation", () => {
  test("cancelling during the body read aborts it and never spawns the worker", async () => {
    const controller = new AbortController();
    const reason = new Error("run cancelled");
    installStorage({
      readObject: async (_client, _command, { signal }) => {
        queueMicrotask(() => controller.abort(reason));
        return await waitForAbort(signal);
      },
    });
    const worker = createWorkerFake();

    const result = await recognize({
      runWorker: worker.runWorker,
      signal: controller.signal,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error.code).toBe("request_failed");
      expect(result.error.cause).toBe(reason);
    }
    expect(worker.stdins).toEqual([]);
  });
});
