import { panic } from "better-result";
import { deserialize, serialize } from "node:v8";

import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import { MalformedXmlReferenceError, XmlReadError } from "@stll/docx-core/xml";
import { XmlResourceLimitError } from "@stll/docx-core/xml/limits";
import { ZipError } from "@stll/docx-core/zip";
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

import { createBinaryFrameReader } from "@/api/lib/file-scan/binary-frame-reader";

/**
 * Persistent binary-framed worker for single-document DOCX parsing operations.
 * Spawned via `openBinaryMessageWorker` (`--smol --no-orphans`) with closed
 * environment and parent-enforced RSS, frame-size, and per-call timeout limits.
 *
 * Wire format: 4-byte big-endian uint32 length header + `node:v8` serialized
 * payload (raw binary ArrayBuffer/Uint8Array, zero base64 inflation, lossless
 * `FolioDocument` structured clone).
 *
 * Known folio-core / docx-core / docx-utils refusal errors are encoded into a
 * closed discriminated union carrying the same error fields as in-process
 * folio-core, nothing more; unknown errors are sent as `{ kind: "unknown" }`
 * so the host reports them as 500 crashes.
 */

type WorkerRequest =
  | {
      readonly id: number;
      readonly op: "parseDocx";
      readonly docxBytes: Uint8Array;
      readonly options?: Parameters<typeof parseDocx>[1];
    }
  | {
      readonly id: number;
      readonly op: "docxToMarkdown";
      readonly docxBytes: Uint8Array;
      readonly options?: Parameters<typeof docxToMarkdown>[1];
    }
  | {
      readonly id: number;
      readonly op: "extractDocxText";
      readonly docxBytes: Uint8Array;
    }
  | {
      readonly id: number;
      readonly op: "readBilingualDocx";
      readonly docxBytes: Uint8Array;
    }
  | {
      readonly id: number;
      readonly op: "extractDocumentStyleSet";
      readonly docxBytes: Uint8Array;
      readonly options: Parameters<typeof extractDocumentStyleSetFromDocx>[1];
    }
  | {
      readonly id: number;
      readonly op: "openCheck";
      readonly docxBytes: Uint8Array;
    }
  | {
      readonly id: number;
      readonly op: "editCheck";
      readonly docxBytes: Uint8Array;
    };

export type SerializedDocxRefusal =
  | {
      readonly kind: "DocxArchiveError";
      readonly reason: DocxUtilsArchiveError["reason"];
    }
  | { readonly kind: "DocxEncryptionError"; readonly code: string }
  | { readonly kind: "DocxParseError" }
  | {
      readonly kind: "FolioDocxPackageInspectionError";
      readonly code: FolioDocxPackageInspectionError["code"];
    }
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
  | {
      readonly kind: "XmlResourceLimitError";
      readonly limit: XmlResourceLimitError["limit"];
      readonly partPath?: string | undefined;
      readonly observed: number;
      readonly allowed: number;
      readonly message: string;
    }
  | {
      readonly kind: "XmlReadError";
      readonly reason: string;
    }
  | {
      readonly kind: "MalformedXmlReferenceError";
      readonly refKind: MalformedXmlReferenceError["kind"];
      readonly part: string;
      readonly offset: number;
      readonly reference: string;
    }
  | {
      readonly kind: "ZipError";
      readonly reason: ZipError["reason"];
      readonly path?: string | undefined;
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

export const serializeRefusal = (error: unknown): SerializedDocxRefusal => {
  let candidate: unknown = error;
  for (let depth = 0; depth < 3 && candidate !== undefined; depth += 1) {
    if (DocxArchiveError.is(candidate)) {
      const reason: DocxUtilsArchiveError["reason"] =
        candidate.reason === "input-too-large" ||
        candidate.reason === "invalid-options"
          ? "load-failed"
          : candidate.reason;
      return { kind: "DocxArchiveError", reason };
    }
    if (DocxUtilsArchiveError.is(candidate)) {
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
    if (XmlResourceLimitError.is(candidate)) {
      return {
        kind: "XmlResourceLimitError",
        limit: candidate.limit,
        ...(candidate.partPath === undefined
          ? {}
          : { partPath: candidate.partPath }),
        observed: candidate.observed,
        allowed: candidate.allowed,
        message: candidate.message,
      };
    }
    if (XmlReadError.is(candidate)) {
      return {
        kind: "XmlReadError",
        reason: candidate.reason,
      };
    }
    if (MalformedXmlReferenceError.is(candidate)) {
      return {
        kind: "MalformedXmlReferenceError",
        refKind: candidate.kind,
        part: candidate.part,
        offset: candidate.offset,
        reference: candidate.reference,
      };
    }
    if (ZipError.is(candidate)) {
      return {
        kind: "ZipError",
        reason: candidate.reason,
        ...(candidate.path === undefined ? {} : { path: candidate.path }),
      };
    }
    candidate = candidate instanceof Error ? candidate.cause : undefined;
  }
  return { kind: "unknown" };
};

const writeFrame = async (
  response: WorkerResponse | { readonly ready: true },
): Promise<void> => {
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
      return await parseDocx(bytes, request.options);
    case "docxToMarkdown":
      return await docxToMarkdown(bytes, request.options);
    case "extractDocxText":
      return await extractDocxText(bytes);
    case "readBilingualDocx":
      return await readBilingualDocx(bytes);
    case "extractDocumentStyleSet":
      return await extractDocumentStyleSetFromDocx(bytes, request.options);
    case "openCheck":
      await FolioDocxReviewer.fromBuffer(bytes, { session: "canonical" });
      return { ok: true };
    case "editCheck":
      return { editable: await canEditDocxShapes(bytes) };
    default: {
      request satisfies never;
      return panic("Unsupported DOCX worker op");
    }
  }
};

const VALID_WORKER_OPS: ReadonlySet<string> = new Set<WorkerRequest["op"]>([
  "parseDocx",
  "docxToMarkdown",
  "extractDocxText",
  "readBilingualDocx",
  "extractDocumentStyleSet",
  "openCheck",
  "editCheck",
]);

const isWorkerRequest = (value: unknown): value is WorkerRequest => {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    typeof value.id !== "number" ||
    !("op" in value) ||
    typeof value.op !== "string" ||
    !("docxBytes" in value) ||
    !(value.docxBytes instanceof Uint8Array)
  ) {
    return false;
  }
  if (!VALID_WORKER_OPS.has(value.op)) {
    return false;
  }
  if (value.op === "extractDocumentStyleSet") {
    return (
      "options" in value &&
      typeof value.options === "object" &&
      value.options !== null
    );
  }
  return true;
};

const MAX_INCOMING_FRAME_BYTES = 256 * 1024 * 1024;

const main = async (): Promise<void> => {
  await writeFrame({ ready: true });
  const pendingFrames: Uint8Array[] = [];
  const reader = createBinaryFrameReader({
    maxFrameBytes: MAX_INCOMING_FRAME_BYTES,
    onFrame: (frame) => {
      pendingFrames.push(frame);
    },
  });
  for await (const chunk of Bun.stdin.stream()) {
    if (reader.push(chunk) === "overflow") {
      process.exit(2);
    }
    while (pendingFrames.length > 0) {
      const payload = pendingFrames.shift();
      if (payload === undefined) {
        break;
      }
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

if (import.meta.main) {
  await main();
}
