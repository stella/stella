import { EventType } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import {
  DESKTOP_RUNNER_DESKTOP_MESSAGE,
  type DesktopRunnerChunk,
  type DesktopRunnerDesktopMessage,
} from "@stll/api-contract/desktop-runner";

import type { SafeId } from "@/api/lib/branded-types";
import { encryptContent } from "@/api/lib/content-encryption";
import type { AskedHashes } from "@/api/lib/desktop-runner/asked-calls";
import {
  openCredentialStart,
  sanitizeFieldCredentials,
  sanitizeOutputCredentials,
} from "@/api/lib/observability/credential-text";
import { isRecord } from "@/api/lib/type-guards";

/**
 * What a run on the member's computer produced, without the credentials in
 * it. Stored run output has the types below, and only this module makes them,
 * so nothing a run produced is stored without passing here; what the chat
 * shows and what a later turn reads come from what is stored. The computer
 * keeps its own files and session as they are.
 */

/** A run message that takes a position in its run's sequence. */
export type SequencedRunMessage = Extract<
  DesktopRunnerDesktopMessage,
  {
    type:
      | typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent
      | typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest
      | typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished;
  }
>;

const SEQUENCED_TYPES: readonly unknown[] = [
  DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent,
  DESKTOP_RUNNER_DESKTOP_MESSAGE.runApprovalRequest,
  DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished,
] satisfies SequencedRunMessage["type"][];

const maskedMessageSchema = v.pipe(
  // Masking replaces text inside strings, so a message keeps its shape.
  v.custom<SequencedRunMessage>(
    (value) => isRecord(value) && SEQUENCED_TYPES.includes(value["type"]),
  ),
  v.brand("MaskedRunMessage"),
);
export type MaskedRunMessage = v.InferOutput<typeof maskedMessageSchema>;

/**
 * A message as its row holds it. The hashes are the server's own: a message a
 * computer sends has no such field once it is read.
 */
export type StoredRunMessage = MaskedRunMessage & {
  readonly askedHashes?: AskedHashes;
};

const maskedStepTextSchema = v.pipe(
  v.object({
    text: v.string(),
    /** UTF-8 bytes of `text`. */
    storedBytes: v.number(),
    /** How many bytes the step produced, counted as `text` is: masked. */
    totalBytes: v.number(),
  }),
  v.brand("MaskedStepText"),
);
export type MaskedStepText = v.InferOutput<typeof maskedStepTextSchema>;

const sealedStepTextSchema = v.pipe(
  v.instance(Buffer),
  v.brand("SealedStepText"),
);
/** The ciphertext of a masked text: what a step's row holds. */
export type SealedStepText = v.InferOutput<typeof sealedStepTextSchema>;

/** `value` with every string in it masked; itself when none held a credential. */
const maskRunValue = (value: unknown): unknown => {
  if (typeof value === "string") {
    return sanitizeOutputCredentials(value);
  }
  if (Array.isArray(value)) {
    const items = value.map(maskRunValue);
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isRecord(value)) {
    return value;
  }
  const entries = Object.entries(value).map(
    ([key, child]) =>
      [
        key,
        typeof child === "string"
          ? sanitizeFieldCredentials(key, child)
          : maskRunValue(child),
      ] as const,
  );
  return entries.some(([key, child]) => child !== value[key])
    ? Object.fromEntries(entries)
    : value;
};

type StepTextInput = {
  /** The start of the step's text the computer sent. */
  text: string;
  /** How many bytes the step produced, sent or not. */
  totalBytes: number;
};

/**
 * A step's text as it is stored. Sizes count the masked text, so a text is
 * shown as cut only when the computer cut it. A cut inside a credential would
 * leave a part no shape recognizes, so an unfinished one at the cut is left
 * out.
 */
export const maskStepText = ({
  text,
  totalBytes,
}: StepTextInput): MaskedStepText => {
  const cut = Buffer.byteLength(text) < totalBytes;
  const kept = cut ? text.slice(0, openCredentialStart(text)) : text;
  const masked = sanitizeOutputCredentials(kept);
  const storedBytes = Buffer.byteLength(masked);
  return v.parse(maskedStepTextSchema, {
    text: masked,
    storedBytes,
    totalBytes: totalBytes - Buffer.byteLength(kept) + storedBytes,
  });
};

/** Encrypt a step's masked text for its row. */
export const sealStepText = async (
  organizationId: SafeId<"organization">,
  { text }: MaskedStepText,
): Promise<{ textEncrypted: SealedStepText; textIv: Buffer }> => {
  const { ciphertext, iv } = await encryptContent(organizationId, text);
  return {
    textEncrypted: v.parse(sealedStepTextSchema, ciphertext),
    textIv: iv,
  };
};

type RunEvent = Extract<
  SequencedRunMessage,
  { type: typeof DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent }
>;

const parsedJson = (text: string): unknown => {
  const parsed = Result.try((): unknown => JSON.parse(text));
  return Result.isError(parsed) ? undefined : parsed.value;
};

/**
 * `delta` masked when it is a whole JSON object, as a call's arguments are
 * sent: value by value, as the server's own copy of them is masked. `null`
 * for a piece of a text.
 */
const maskWholeArguments = (delta: string): string | null => {
  const parsed = parsedJson(delta);
  if (!isRecord(parsed)) {
    return null;
  }
  const masked = maskRunValue(parsed);
  return masked === parsed ? delta : JSON.stringify(masked);
};

/** `event` with everything masked and `delta`, which already is, as its text. */
const withDelta = (event: RunEvent, delta: string): MaskedRunMessage => {
  const masked = maskRunValue({
    ...event,
    chunk: { ...event.chunk, delta: "" },
  });
  return v.parse(
    maskedMessageSchema,
    isRecord(masked) && isRecord(masked["chunk"])
      ? { ...masked, chunk: { ...masked["chunk"], delta } }
      : masked,
  );
};

/** `message` masked on its own: the pieces of a text come through a mask. */
export const maskRunMessage = (
  message: SequencedRunMessage,
): MaskedRunMessage => {
  if (
    message.type === DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent &&
    (message.chunk.type === EventType.TOOL_CALL_ARGS ||
      message.chunk.type === EventType.TOOL_CALL_CHUNK) &&
    typeof message.chunk["delta"] === "string"
  ) {
    const delta = maskWholeArguments(message.chunk["delta"]);
    if (delta !== null) {
      return withDelta(message, delta);
    }
  }
  return v.parse(maskedMessageSchema, maskRunValue(message));
};

/** The chunks that carry or end a text, by what the text is. */
const TEXT_CHUNKS = [
  {
    text: "answer",
    idField: "messageId",
    types: [
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_CHUNK,
      EventType.TEXT_MESSAGE_END,
    ],
  },
  {
    text: "reasoning",
    idField: "messageId",
    types: [
      EventType.REASONING_MESSAGE_CONTENT,
      EventType.REASONING_MESSAGE_CHUNK,
      EventType.REASONING_MESSAGE_END,
    ],
  },
  {
    text: "arguments",
    idField: "toolCallId",
    types: [
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_CHUNK,
      EventType.TOOL_CALL_END,
    ],
  },
] as const satisfies readonly {
  text: string;
  idField: string;
  types: readonly EventType[];
}[];

/** The text `chunk` belongs to: the id a chat joins its pieces by. */
const textKeyOf = (chunk: DesktopRunnerChunk): string | null => {
  const carried = TEXT_CHUNKS.find(({ types }) =>
    types.some((type) => type === chunk.type),
  );
  return carried === undefined
    ? null
    : `${carried.text}:${String(chunk[carried.idField])}`;
};

type TextPiece = { event: RunEvent; key: string; delta: string };

/** The piece of a longer text `message` carries, if it carries one. */
const textPieceOf = (message: SequencedRunMessage): TextPiece | null => {
  if (message.type !== DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent) {
    return null;
  }
  const key = textKeyOf(message.chunk);
  const delta = message.chunk["delta"];
  if (
    key === null ||
    typeof delta !== "string" ||
    (key.startsWith("arguments:") && isRecord(parsedJson(delta)))
  ) {
    return null;
  }
  return { event: message, key, delta };
};

/** A piece kept back, and the text that is settled once the next one comes. */
type HeldPiece = { event: RunEvent; key: string; text: string };

/** The unfinished end of a text whose pieces were already passed on. */
type PassedEnd = { text: string; shown: string };

type RunTexts = { held: HeldPiece | null; passed: Map<string, PassedEnd> };

/** Runs of one socket whose texts are followed: as many as it may hold. */
const MAX_FOLLOWED_RUNS = 64;
/** Texts of one run that other messages interrupted mid-credential. */
const MAX_PASSED_TEXTS = 16;
/** A piece past this is passed on at once. */
const MAX_HELD_CHARS = 128 * 1024;

/** What `masked` adds to `shown`; all that follows where the two part. */
const beyond = (shown: string, masked: string): string => {
  let shared = 0;
  while (shared < shown.length && shown[shared] === masked[shared]) {
    shared += 1;
  }
  return masked.slice(shared);
};

/** What is to be stored now that a message arrived. */
type SettledRunMessages = {
  /** The message kept back before it, which is stored first. */
  earlier: MaskedRunMessage | null;
  /** The message itself; `null` while it is kept back. */
  current: MaskedRunMessage | null;
};

export type RunOutputMask = {
  readonly next: (message: SequencedRunMessage) => SettledRunMessages;
};

/**
 * Masks the messages of one socket's runs. A text streams in pieces, and a
 * credential can lie across two: a piece that ends inside what may be one is
 * kept back until the run's next message, which either continues it or shows
 * that it was whole. A piece kept back is not acknowledged, so the computer
 * still holds it and sends it again on its next socket.
 */
export const createRunOutputMask = (): RunOutputMask => {
  const runs = new Map<string, RunTexts>();

  const follow = (runId: string): RunTexts | null => {
    const known = runs.get(runId);
    if (known !== undefined) {
      return known;
    }
    if (runs.size >= MAX_FOLLOWED_RUNS) {
      return null;
    }
    const texts: RunTexts = { held: null, passed: new Map() };
    runs.set(runId, texts);
    return texts;
  };

  /** Pass `text` on whole, and remember its end if more may complete it. */
  const passOn = (texts: RunTexts, key: string, text: string) => {
    const end = text.slice(openCredentialStart(text));
    texts.passed.delete(key);
    if (end !== "" && texts.passed.size < MAX_PASSED_TEXTS) {
      texts.passed.set(key, {
        text: end,
        shown: sanitizeOutputCredentials(end),
      });
    }
    return sanitizeOutputCredentials(text);
  };

  const nextPiece = (
    texts: RunTexts,
    { event, key, delta }: TextPiece,
    before: string,
  ): MaskedRunMessage | null => {
    const passed = texts.passed.get(key);
    if (passed !== undefined) {
      const masked = passOn(texts, key, `${passed.text}${delta}`);
      return withDelta(event, beyond(passed.shown, masked));
    }
    const text = `${before}${delta}`;
    if (
      openCredentialStart(text) < text.length &&
      text.length <= MAX_HELD_CHARS
    ) {
      texts.held = { event, key, text };
      return null;
    }
    return withDelta(event, passOn(texts, key, text));
  };

  return {
    next: (message) => {
      const texts = follow(message.runId);
      if (texts === null) {
        return { earlier: null, current: maskRunMessage(message) };
      }
      const { held } = texts;
      texts.held = null;
      const piece = textPieceOf(message);
      if (
        held !== null &&
        piece?.key === held.key &&
        message.seq === held.event.seq + 1
      ) {
        const start = openCredentialStart(held.text);
        const settled = sanitizeOutputCredentials(held.text.slice(0, start));
        return {
          earlier: withDelta(held.event, settled),
          current: nextPiece(texts, piece, held.text.slice(start)),
        };
      }
      const earlier =
        held === null
          ? null
          : withDelta(held.event, passOn(texts, held.key, held.text));
      if (piece !== null) {
        return { earlier, current: nextPiece(texts, piece, "") };
      }
      if (message.type === DESKTOP_RUNNER_DESKTOP_MESSAGE.runFinished) {
        runs.delete(message.runId);
      } else if (message.type === DESKTOP_RUNNER_DESKTOP_MESSAGE.runEvent) {
        // The end of a text is the only message with its key and no piece.
        const ended = textKeyOf(message.chunk);
        if (ended !== null) {
          texts.passed.delete(ended);
        }
      }
      return { earlier, current: maskRunMessage(message) };
    },
  };
};
