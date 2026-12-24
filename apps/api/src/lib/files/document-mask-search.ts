/**
 * Searches a document's text for the organization's listed terms in a worker
 * process of its own. The engine compares every term with the whole text in
 * one native call, which a long list on a long document keeps busy for
 * seconds: in a process it holds up no other request, and unlike a thread a
 * process can be stopped in the middle of that call.
 */

import { Result } from "better-result";
import * as v from "valibot";

import {
  SUBPROCESS_TERMINATION_REASON,
  SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import {
  type DocumentMaskAnswer,
  documentMaskAnswerSchema,
  type DocumentMaskRequest,
} from "@/api/lib/files/document-mask-protocol";
import { LIMITS } from "@/api/lib/limits";
import { admitWork, WorkRefusal } from "@/api/lib/load/work-admission";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import { spawnBinaryWorker } from "@/api/lib/subprocess";

const MASK_ANSWER_MAX_BYTES = 8 * 1024 * 1024;

type DocumentMaskSearch =
  | { status: "searched"; matches: DocumentMaskAnswer }
  /** The server had no capacity yet; nothing was searched. */
  | { status: "deferred"; retryAfterMs: number }
  /** Stopped for its own size, which a retry repeats. */
  | { status: "over-limit" }
  | { status: "failed"; cause: unknown };

type SearchDocumentMaskOptions = {
  text: string;
  terms: readonly (Omit<DocumentMaskRequest["terms"][number], "variants"> & {
    variants: readonly string[];
  })[];
  /** Aborting stops the search and frees its slot. */
  signal: AbortSignal;
  timeoutMs?: number | undefined;
  maxRssBytes?: number | undefined;
};

/** The distinct wordings of the listed terms the text contains. */
export const searchDocumentMask = async ({
  text,
  terms,
  signal,
  timeoutMs = LIMITS.documentMaskSearchTimeoutMs,
  maxRssBytes = LIMITS.documentMaskWorkerRssMaxBytes,
}: SearchDocumentMaskOptions): Promise<DocumentMaskSearch> => {
  const request = {
    text,
    terms: terms.map(({ canonical, label, variants }) => ({
      canonical,
      label,
      variants: [...variants],
    })),
  } satisfies DocumentMaskRequest;
  const admitted = await admitWork({
    pool: "document-mask",
    kind: "document-mask",
    bytes: text.length,
    signal,
    run: async (admission) =>
      await spawnBinaryWorker({
        workerPath: resolveRuntimeWorkerPath({
          outputFile: RUNTIME_WORKER_FILES.documentMask,
          sourceDir: import.meta.dir,
          sourceFile: "document-mask-worker.ts",
        }),
        // Not an argument: process lists show those, and these are the terms.
        stdin: new Blob([JSON.stringify(request)]),
        maxOutputBytes: MASK_ANSWER_MAX_BYTES,
        maxRssBytes,
        timeoutMs,
        signal: admission.signal,
      }),
  });
  if (admitted.isErr()) {
    const { error } = admitted;
    return WorkRefusal.is(error) && error.reason !== "aborted"
      ? { status: "deferred", retryAfterMs: error.retryAfterMs }
      : { status: "failed", cause: error };
  }
  const answered = admitted.value;
  if (answered.isErr()) {
    const reason = answered.error.termination?.reason;
    return reason === SUBPROCESS_TERMINATION_REASON.timeout ||
      reason === SUBPROCESS_TERMINATION_REASON.memory
      ? { status: "over-limit" }
      : { status: "failed", cause: answered.error };
  }
  const answer = Result.try((): unknown =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(answered.value),
    ),
  ).andThen((value) => {
    const parsed = v.safeParse(documentMaskAnswerSchema, value);
    return parsed.success
      ? Result.ok(parsed.output)
      : Result.err(new v.ValiError(parsed.issues));
  });
  return answer.isOk()
    ? { status: "searched", matches: answer.value }
    : {
        status: "failed",
        cause: new SubprocessError({
          message: "Document mask worker returned an invalid response",
          exitCode: 0,
          termination: null,
          cause: answer.error,
        }),
      };
};
