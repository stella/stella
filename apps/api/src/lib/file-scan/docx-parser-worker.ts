import { panic } from "better-result";
import { deserialize, serialize } from "node:v8";

import { DocxArchiveError as DocxUtilsArchiveError } from "@stll/docx-utils";
import {
  DocxArchiveError,
  docxToMarkdown,
  extractDocumentStyleSetFromDocx,
  extractDocxText,
  FolioDocxPackageInspectionError,
  FolioDocxReviewer,
  InvalidBilingualDocumentOptionsError,
  InvalidFolioOptionsError,
  parseDocx,
  readBilingualDocx,
} from "@stll/folio-core/server";

/**
 * Persistent binary-framed worker for single-document DOCX parsing operations.
 * Spawned via `openBinaryMessageWorker` (`--smol --no-orphans`) with closed
 * environment and parent-enforced RSS, frame-size, and per-call timeout limits.
 *
 * Wire format: 4-byte big-endian uint32 length header + `node:v8` serialized
 * payload (raw binary ArrayBuffer/Uint8Array, zero base64 inflation, lossless
 * `FolioDocument` structured clone).
 *
 * Known folio-core / docx-utils refusal errors are encoded into a closed
 * discriminated union (never echoing document text); unknown errors are sent
 * as `{ kind: "unknown" }` so the host reports them as 500 crashes.
 */

type DocxLightOp =
  | "parseDocx"
  | "docxToMarkdown"
  | "extractDocxText"
  | "readBilingualDocx"
  | "extractDocumentStyleSet"
  | "openCheck";

type WorkerRequest = {
  readonly id: number;
  readonly op: DocxLightOp;
  readonly docxBytes: Uint8Array;
  readonly options?: unknown;
};

export type SerializedDocxRefusal =
  | { readonly kind: "DocxArchiveError"; readonly reason: string }
  | { readonly kind: "DocxEncryptionError"; readonly code: string }
  | { readonly kind: "DocxParseError" }
  | { readonly kind: "FolioDocxPackageInspectionError"; readonly code: string }
  | {
      readonly kind: "InvalidBilingualDocumentOptionsError";
      readonly option: "tableLayout" | "targetStyleSuffix";
    }
  | {
      readonly kind: "InvalidFolioOptionsError";
      readonly entry: string;
      readonly path: string;
      readonly reason: string;
    }
  | { readonly kind: "unknown" };

type WorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly result: unknown;
      readonly rssBytes: number;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly refusal: SerializedDocxRefusal;
      readonly rssBytes: number;
    };

const serializeRefusal = (error: unknown): SerializedDocxRefusal => {
  let candidate: unknown = error;
  for (let depth = 0; depth < 3 && candidate !== undefined; depth += 1) {
    if (DocxArchiveError.is(candidate) || DocxUtilsArchiveError.is(candidate)) {
      return { kind: "DocxArchiveError", reason: candidate.reason };
    }
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      "_tag" in candidate
    ) {
      if (candidate._tag === "DocxEncryptionError") {
        const code =
          "code" in candidate && typeof candidate.code === "string"
            ? candidate.code
            : "UNRECOGNIZED_FORMAT";
        return { kind: "DocxEncryptionError", code };
      }
      if (candidate._tag === "DocxParseError") {
        return { kind: "DocxParseError" };
      }
    }
    if (FolioDocxPackageInspectionError.is(candidate)) {
      return {
        kind: "FolioDocxPackageInspectionError",
        code: candidate.code,
      };
    }
    if (InvalidBilingualDocumentOptionsError.is(candidate)) {
      return {
        kind: "InvalidBilingualDocumentOptionsError",
        option: candidate.option,
      };
    }
    if (InvalidFolioOptionsError.is(candidate)) {
      return {
        kind: "InvalidFolioOptionsError",
        entry: candidate.entry,
        path: candidate.path,
        reason: candidate.reason,
      };
    }
    candidate = candidate instanceof Error ? candidate.cause : undefined;
  }
  return { kind: "unknown" };
};

const writeFrame = async (response: WorkerResponse): Promise<void> => {
  const payload = serialize(response);
  const frame = new Uint8Array(4 + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(frame, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
};

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  new Uint8Array(bytes).buffer;

const runOperation = async (request: WorkerRequest): Promise<unknown> => {
  const bytes = toArrayBuffer(request.docxBytes);
  switch (request.op) {
    case "parseDocx":
      return await parseDocx(
        bytes,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structured-clone IPC boundary for typed folio-core options
        request.options as Parameters<typeof parseDocx>[1],
      );
    case "docxToMarkdown":
      return await docxToMarkdown(
        bytes,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structured-clone IPC boundary for typed folio-core options
        request.options as Parameters<typeof docxToMarkdown>[1],
      );
    case "extractDocxText":
      return await extractDocxText(bytes);
    case "readBilingualDocx":
      return await readBilingualDocx(bytes);
    case "extractDocumentStyleSet":
      return await extractDocumentStyleSetFromDocx(
        bytes,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- structured-clone IPC boundary for typed folio-core options
        request.options as Parameters<
          typeof extractDocumentStyleSetFromDocx
        >[1],
      );
    case "openCheck":
      await FolioDocxReviewer.fromBuffer(bytes, { session: "canonical" });
      return { ok: true };
    default: {
      request.op satisfies never;
      return panic(`Unsupported DOCX worker op: ${String(request.op)}`);
    }
  }
};

const isWorkerRequest = (value: unknown): value is WorkerRequest =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { id?: unknown }).id === "number" &&
  typeof (value as { op?: unknown }).op === "string" &&
  (value as { docxBytes?: unknown }).docxBytes instanceof Uint8Array;

const main = async (): Promise<void> => {
  let buffered = new Uint8Array(0);
  for await (const chunk of Bun.stdin.stream()) {
    if (buffered.byteLength === 0) {
      buffered = new Uint8Array(chunk);
    } else {
      const merged = new Uint8Array(buffered.byteLength + chunk.byteLength);
      merged.set(buffered);
      merged.set(chunk, buffered.byteLength);
      buffered = merged;
    }
    while (buffered.byteLength >= 4) {
      const view = new DataView(
        buffered.buffer,
        buffered.byteOffset,
        buffered.byteLength,
      );
      const len = view.getUint32(0, false);
      if (buffered.byteLength < 4 + len) {
        break;
      }
      const payload = buffered.subarray(4, 4 + len);
      buffered = buffered.subarray(4 + len);
      let decoded: unknown;
      try {
        decoded = deserialize(payload);
      } catch {
        process.exit(2);
      }
      if (!isWorkerRequest(decoded)) {
        process.exit(2);
      }
      const request = decoded;
      try {
        const result = await runOperation(request);
        await writeFrame({
          id: request.id,
          ok: true,
          result,
          rssBytes: process.memoryUsage.rss(),
        });
      } catch (error) {
        await writeFrame({
          id: request.id,
          ok: false,
          refusal: serializeRefusal(error),
          rssBytes: process.memoryUsage.rss(),
        });
      }
    }
  }
};

await main();
