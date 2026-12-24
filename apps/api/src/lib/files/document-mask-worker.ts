/**
 * Document mask worker, a standalone Bun subprocess.
 *
 *   stdin  → the text and the listed terms, as `documentMaskRequestSchema`
 *   stdout → the wordings found, as a JSON `DocumentMaskAnswer`
 *   stderr → the type of a failure, never its message, which may quote a term
 */

import { Result } from "better-result";
import * as v from "valibot";

import { sanitizeErrorForOutput } from "@stll/errors";

import { documentMaskMatches } from "@/api/lib/files/document-mask-matches";
import {
  type DocumentMaskAnswer,
  documentMaskRequestSchema,
} from "@/api/lib/files/document-mask-protocol";
import { writeWorkerStdout } from "@/api/lib/subprocess";

const searched = await Result.tryPromise({
  try: async () => {
    const request: unknown = JSON.parse(await Bun.stdin.text());
    const { text, terms } = v.parse(documentMaskRequestSchema, request);
    const matches: DocumentMaskAnswer = await documentMaskMatches(text, terms);
    await writeWorkerStdout(JSON.stringify(matches));
  },
  catch: sanitizeErrorForOutput,
});
if (searched.isErr()) {
  const { error } = searched;
  const type = error instanceof Error ? error.name : "UnknownError";
  process.stderr.write(`document-mask-worker error: ${type}\n`);
  process.exit(1);
}
