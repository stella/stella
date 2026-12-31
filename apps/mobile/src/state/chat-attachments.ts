import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  CHAT_FILE_TYPE_CONFIG,
  chatFileMimeType,
} from "@stll/api-contract/chat-file-types";
import type { ChatFileMimeType } from "@stll/api-contract/chat-file-types";
import {
  CHAT_FILE_ANONYMIZATION_REFUSAL_CODE,
  CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE,
  type ChatLocalRunSteerRefusal,
} from "@stll/api-contract/chat-run-target";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
  ENCRYPTED_CONTENT_ERROR_CODE,
} from "@stll/api-contract/error";
import type { ChatInputRefusalCode } from "@stll/api-contract/error";
import {
  CHAT_CONTEXT_FILE_MAX_BYTES,
  CHAT_FILES_PER_MESSAGE,
} from "@stll/chat-limits";

import type { ApiError } from "@/state/api-request";
import type { RequestFailure } from "@/state/chat-commands";
import {
  type SharedChatRefusal,
  sharedChatRefusalOf,
} from "@/state/chat-thread-shares";

/** The largest file chat takes, as the server checks it. */
export const CHAT_FILE_MAX_BYTES = CHAT_CONTEXT_FILE_MAX_BYTES;

/** The types the system document picker offers: those chat takes. */
export const CHAT_FILE_PICKER_TYPES: readonly ChatFileMimeType[] =
  CHAT_FILE_TYPE_CONFIG.map(({ mimeType }) => mimeType);

/** A file the person chose, as the picker or the scanner hands it over. */
export type PickedFile = {
  readonly uri: string;
  readonly name: string;
  /** Absent when the picker could not tell; the name's extension then decides. */
  readonly mimeType?: string | null | undefined;
  /** Absent when the picker could not tell; the read bytes then decide. */
  readonly size?: number | null | undefined;
};

/** Why a file was left out of the message. */
export type AttachmentRefusal = "unsupported" | "too-large" | "too-many";

/**
 * A file in the composer: read from the phone into the data URL it is sent
 * as, then ready, or failed to read.
 */
export type ChatAttachment = {
  readonly id: string;
  readonly uri: string;
  readonly name: string;
  readonly mimeType: ChatFileMimeType;
  /** Bytes, once known. */
  readonly size: number | undefined;
  readonly state:
    | { readonly status: "reading" }
    | { readonly status: "ready"; readonly dataUrl: string }
    | { readonly status: "failed" };
};

/** A file as a sent message carries it, and as the thread shows it. */
export type SentFile = {
  readonly name: string;
  readonly mimeType: string;
};

const validByteLength = (
  value: number | null | undefined,
): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

const parseContentLength = (header: string | null): number | undefined => {
  if (header === null) {
    return undefined;
  }
  const parsed = parseIntegerToken(header.trim(), { sign: "unsigned" });
  return Result.isOk(parsed) ? parsed.value : undefined;
};

/**
 * Picked files added to those already in the composer, each to be read.
 * Files chat does not take, files over the size limit and files past the
 * per-message limit are left out, and the first reason one was is reported.
 */
export const admitPickedFiles = ({
  current,
  fileSize,
  newId,
  picked,
}: {
  readonly current: readonly ChatAttachment[];
  /** Fallback size check when the picker omits `file.size`. */
  readonly fileSize?: (uri: string) => number | undefined;
  readonly newId: () => string;
  readonly picked: readonly PickedFile[];
}): {
  readonly added: readonly ChatAttachment[];
  readonly refused: AttachmentRefusal | undefined;
} => {
  const added: ChatAttachment[] = [];
  let refused: AttachmentRefusal | undefined = undefined;
  for (const file of picked) {
    const mimeType = chatFileMimeType(file.name, file.mimeType);
    if (mimeType === undefined) {
      refused ??= "unsupported";
      continue;
    }
    const size =
      validByteLength(file.size) ?? validByteLength(fileSize?.(file.uri));
    if (size !== undefined && size > CHAT_FILE_MAX_BYTES) {
      refused ??= "too-large";
      continue;
    }
    if (current.length + added.length >= CHAT_FILES_PER_MESSAGE) {
      refused ??= "too-many";
      continue;
    }
    added.push({
      id: newId(),
      uri: file.uri,
      name: file.name,
      mimeType,
      size,
      state: { status: "reading" },
    });
  }
  return { added, refused };
};

/** What reading a file URI into a data URL came to. */
export type DataUrlReadOutcome =
  | { readonly status: "ok"; readonly dataUrl: string }
  | { readonly status: "too-large" }
  | { readonly status: "failed" };

/**
 * Reads a file URI into a data URL while checking its length on disk, from
 * response metadata, and on the blob before base64-encoding into memory.
 */
export const readBoundedDataUrl = async (
  uri: string,
  {
    fetchUri,
    fileSize,
    maxBytes = CHAT_FILE_MAX_BYTES,
    readBlob,
  }: {
    readonly fetchUri: (uri: string) => Promise<Response>;
    readonly fileSize?: (uri: string) => number | undefined;
    readonly maxBytes?: number;
    readonly readBlob: (blob: Blob) => Promise<string>;
  },
): Promise<DataUrlReadOutcome> => {
  const diskSize = validByteLength(fileSize?.(uri));
  if (diskSize !== undefined && diskSize > maxBytes) {
    return { status: "too-large" };
  }
  const read = await Result.tryPromise(async () => {
    const response = await fetchUri(uri);
    const headerLength = parseContentLength(
      response.headers.get("content-length"),
    );
    if (headerLength !== undefined && headerLength > maxBytes) {
      return { status: "too-large" } as const;
    }
    const blob = await response.blob();
    if (blob.size > maxBytes) {
      return { status: "too-large" } as const;
    }
    const dataUrl = await readBlob(blob);
    return { status: "ok", dataUrl } as const;
  });
  return Result.isOk(read) ? read.value : { status: "failed" };
};

/** The bytes a base64 payload holds. */
export const base64Bytes = (payload: string): number => {
  const whole = Math.floor((payload.length * 3) / 4);
  // Each trailing "=" stands for one byte the last group does not carry.
  if (payload.endsWith("==")) {
    return Math.max(0, whole - 2);
  }
  if (payload.endsWith("=")) {
    return Math.max(0, whole - 1);
  }
  return whole;
};

/**
 * What reading a file gave, as the attachment it makes: ready with its data
 * URL, which names the chat type (a reader names whatever type the file
 * system guessed, which the server would refuse as a mismatch), or failed.
 * Too large once its bytes are counted is a refusal, not a failure.
 */
export const readAttachment = (
  attachment: ChatAttachment,
  readerResult: string | undefined,
): ChatAttachment | AttachmentRefusal => {
  const marker = ";base64,";
  const at = readerResult?.indexOf(marker) ?? -1;
  if (
    readerResult === undefined ||
    !readerResult.startsWith("data:") ||
    at === -1
  ) {
    return { ...attachment, state: { status: "failed" } };
  }
  const payload = readerResult.slice(at + marker.length);
  const size = base64Bytes(payload);
  if (size > CHAT_FILE_MAX_BYTES) {
    return "too-large";
  }
  if (!hasValidImageHeader(attachment.mimeType, payload)) {
    return "unsupported";
  }
  return {
    ...attachment,
    size,
    state: {
      status: "ready",
      dataUrl: `data:${attachment.mimeType};base64,${payload}`,
    },
  };
};

/**
 * Checks the leading magic bytes for supported raster image MIME types so
 * non-image files claiming an image type or empty payloads are rejected before
 * attaching.
 */
const hasValidImageHeader = (
  mimeType: string,
  base64Payload: string,
): boolean => {
  if (!mimeType.startsWith("image/")) {
    return true;
  }
  const head = decodeBase64Prefix(base64Payload, 12);
  if (head === null) {
    return false;
  }
  switch (mimeType) {
    case "image/png":
      return (
        head.length >= 8 &&
        head[0] === 0x89 &&
        head[1] === 0x50 &&
        head[2] === 0x4e &&
        head[3] === 0x47 &&
        head[4] === 0x0d &&
        head[5] === 0x0a &&
        head[6] === 0x1a &&
        head[7] === 0x0a
      );
    case "image/jpeg":
      return (
        head.length >= 3 &&
        head[0] === 0xff &&
        head[1] === 0xd8 &&
        head[2] === 0xff
      );
    case "image/gif":
      return (
        head.length >= 6 &&
        head[0] === 0x47 &&
        head[1] === 0x49 &&
        head[2] === 0x46 &&
        head[3] === 0x38 &&
        (head[4] === 0x37 || head[4] === 0x39) &&
        head[5] === 0x61
      );
    case "image/webp":
      return (
        head.length >= 12 &&
        head[0] === 0x52 &&
        head[1] === 0x49 &&
        head[2] === 0x46 &&
        head[3] === 0x46 &&
        head[8] === 0x57 &&
        head[9] === 0x45 &&
        head[10] === 0x42 &&
        head[11] === 0x50
      );
    default:
      return head.length > 0;
  }
};

const decodeBase64Prefix = (
  base64: string,
  maxBytes: number,
): Uint8Array | null => {
  const clean = base64
    .slice(0, Math.ceil(maxBytes / 3) * 4 + 4)
    .replace(/\s+/gu, "");
  const usableLength = Math.floor(clean.length / 4) * 4;
  if (usableLength < 4) {
    return null;
  }
  const chunk = clean.slice(0, usableLength);
  const decoded = Result.try(() => atob(chunk));
  if (Result.isError(decoded)) {
    return null;
  }
  const count = Math.min(decoded.value.length, maxBytes);
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) {
    bytes[i] = decoded.value.codePointAt(i) ?? 0;
  }
  return bytes;
};

/** Whether the composer may send: no file is still reading or failed. */
export const attachmentsSendable = (
  attachments: readonly ChatAttachment[],
): boolean =>
  attachments.every((attachment) => attachment.state.status === "ready");

/** A file ready to go, as the message sends it. */
export type ReadyFile = SentFile & { readonly dataUrl: string };

/** What the composer hands over to send: the text, and the files read for it. */
export type ChatDraft = {
  readonly text: string;
  readonly files: readonly ReadyFile[];
};

/** The files ready to send, in the order they were added. */
export const readyFiles = (
  attachments: readonly ChatAttachment[],
): readonly ReadyFile[] =>
  attachments.flatMap((attachment) =>
    attachment.state.status === "ready"
      ? [
          {
            name: attachment.name,
            mimeType: attachment.mimeType,
            dataUrl: attachment.state.dataUrl,
          },
        ]
      : [],
  );

/**
 * The message parts that carry `files`, as the web builds them: an image or
 * a document whose source is the file's data URL and whose metadata names
 * the file. The server scans and stores each one and keeps a reference to
 * the stored file in the message in its place.
 */
export const attachmentParts = (files: readonly ReadyFile[]) =>
  files.map((file) => ({
    type: file.mimeType.startsWith("image/") ? "image" : "document",
    source: { type: "url", value: file.dataUrl, mimeType: file.mimeType },
    metadata: { filename: file.name },
  }));

/**
 * Why the turn running on the person's computer does not hold a message
 * handed to it: it said so, or it ended (`unconfirmed`) before it said.
 */
export type SteerDraftRefusal = {
  readonly type: "steer";
  readonly reason: ChatLocalRunSteerRefusal | "unconfirmed";
};

/**
 * Why the server refused a message: a file it would not take, an anonymized
 * message to the agent on the member's computer, or anything else.
 */
type NamedSendRefusal =
  | "failed"
  | "file-refused"
  | "file-not-anonymizable"
  /** An earlier message of the chat holds the file. */
  | "earlier-file-not-anonymizable"
  | "local-run-not-anonymizable"
  | SharedChatRefusal;

/** The server may have the message all the same; `refusal` is what it said to
 *  the request it answered, if it answered one. */
export type UnconfirmedSend = {
  readonly type: "unconfirmed";
  readonly refusal: NamedSendRefusal;
};

/** What a message comes to that failed before the server named its turn. */
export type ServerSendRefusal = NamedSendRefusal | UnconfirmedSend;

/**
 * Why a message was not sent: the server refused it, it could not answer the
 * question it was written to (`reply-*`), or a running turn did not take it.
 */
export type SendRefusal =
  | ServerSendRefusal
  | "reply-too-long"
  | "reply-partial-not-taken"
  | "reply-not-sent"
  /** Its request got no answer: the words may have arrived. */
  | "reply-unconfirmed"
  | "reply-question-closed"
  /** A card asks for a secret, which the words may be. */
  | "reply-secret-in-card"
  | SteerDraftRefusal;

/**
 * How a draft's text goes: as the thread sends it (anonymized once the thread
 * has sent anonymized text), or as written, which the member picks after a
 * refusal that only sending it as written gets past.
 */
export type DraftSendMode = "as-thread" | "as-written";

/**
 * Whether sending the draft as written gets it past `refusal`: the agent on
 * the member's computer never runs anonymized, so the web's "Send without
 * anonymization" is the way on.
 */
export const asWrittenGetsPast = (refusal: SendRefusal | undefined): boolean =>
  answeredRefusal(refusal) === "local-run-not-anonymizable";

/** What the server said to the request it answered, which names the way on
 *  also where an earlier attempt may have arrived. */
export const answeredRefusal = (
  refusal: SendRefusal | undefined,
): Exclude<SendRefusal, UnconfirmedSend> | undefined =>
  typeof refusal === "object" && refusal.type === "unconfirmed"
    ? refusal.refusal
    : refusal;

/** Whether the draft is sent anonymized. */
export const sendsAnonymized = ({
  mode,
  threadAnonymized,
}: {
  readonly mode: DraftSendMode;
  /** The thread has sent anonymized text before. */
  readonly threadAnonymized: boolean;
}): boolean => mode === "as-thread" && threadAnonymized;

/**
 * Whether a turn can take the draft mid-turn: a steer carries text only, so
 * a draft with files waits in the queue instead.
 */
export const steersDraft = (draft: ChatDraft): boolean =>
  draft.files.length === 0;

/** What a message that failed comes to. Only one the server is known not to
 *  have was refused; any other may have arrived. */
export const sendRefusal = (
  { error, undelivered }: RequestFailure,
  withFiles: boolean,
): ServerSendRefusal => {
  const refusal = namedRefusal(error, withFiles);
  return undelivered === "not_sent"
    ? refusal
    : { type: "unconfirmed", refusal };
};

/** What each refusal of a message's content says of the files with it. */
const INPUT_REFUSAL = {
  [CHAT_INPUT_REFUSAL_CODE.activeFileNoText]: "failed",
  [CHAT_INPUT_REFUSAL_CODE.activeFileTooLarge]: "failed",
  [CHAT_INPUT_REFUSAL_CODE.agentRunAtPlan]: "failed",
  [CHAT_INPUT_REFUSAL_CODE.agentRunsDisabled]: "failed",
  [CHAT_INPUT_REFUSAL_CODE.attachmentNoText]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.attachmentUnsupported]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.documentUnsupported]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.imageInvalid]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.imageUnsupported]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.pdfHiddenText]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.pdfNotChecked]: "file-refused",
  [CHAT_INPUT_REFUSAL_CODE.toolsUnsupported]: "failed",
} as const satisfies Record<ChatInputRefusalCode, NamedSendRefusal>;

const FILE_REFUSAL_BY_CODE: ReadonlyMap<string, NamedSendRefusal> = new Map([
  ...Object.entries(INPUT_REFUSAL),
  [API_FILE_SECURITY_REJECTED_ERROR_CODE, "file-refused"],
  [ENCRYPTED_CONTENT_ERROR_CODE, "file-refused"],
  [CHAT_FILE_ANONYMIZATION_REFUSAL_CODE.sent, "file-not-anonymizable"],
]);

const namedRefusal = (
  error: ApiError,
  withFiles: boolean,
): NamedSendRefusal => {
  const shared = sharedChatRefusalOf(error);
  if (shared !== null) {
    return shared;
  }
  const { code, status } =
    error._tag === "ApiRequestError"
      ? error
      : { code: undefined, status: undefined };
  if (code === CHAT_LOCAL_RUN_ANONYMIZED_REFUSAL_CODE) {
    return "local-run-not-anonymizable";
  }
  if (code === CHAT_FILE_ANONYMIZATION_REFUSAL_CODE.earlier) {
    return "earlier-file-not-anonymizable";
  }
  if (!withFiles) {
    return "failed";
  }
  const named = code === undefined ? undefined : FILE_REFUSAL_BY_CODE.get(code);
  if (named !== undefined) {
    return named;
  }
  // A 422 without one of these codes says nothing of the files.
  return status === 400 || status === 413 ? "file-refused" : "failed";
};
