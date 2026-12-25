import { panic } from "better-result";
import { deepEquals } from "bun";

import { normalizeChatPartForPersistence } from "@/api/handlers/chat/chat-message-parts";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { arrayOrEmpty } from "@/api/lib/array";
import {
  CHAT_REF_ENCODING,
  type ChatRefEncoding,
} from "@/api/lib/chat/ref-token";

type ChatToolCallPart = Extract<ChatPart, { type: "tool-call" }>;

/**
 * The answer a run went on with, twice: as the thread stores it, and as the
 * run was handed it. The handed copy is prepared for the run: ids stand as
 * refs, names as placeholders, matters outside the run's reach are taken out.
 */
type ContinuedAnswer = {
  handed: Pick<ChatMessage, "parts">;
  stored: Pick<ChatMessage, "parts">;
};

type PartCopies = { handed: ChatPart; stored: ChatPart };

type CallArguments = Pick<ChatToolCallPart, "arguments" | "input">;

/** What the thread already stores of the message a run ends with. */
export type StoredShare = {
  /** The calls the run made, or changed: the call itself or a result of it. */
  changedCallIds: ReadonlySet<string>;
  /** Each part the run left, whose copy preparing had changed, with the stored
   *  part it stands for. */
  parts: ReadonlyMap<ChatPart, ChatPart>;
  /** Every part the run left unchanged from the stored answer, prepared or not. */
  unchangedParts: ReadonlyMap<ChatPart, ChatPart>;
  /** Each text/thinking part the run extended by appending to the stored copy,
   *  mapped to the stored content it grew from. */
  grownTextPrefixes: ReadonlyMap<ChatPart, string>;
  /** Each result the run left, of a call it left, that it was handed as stored,
   *  with the stored one. */
  resultsHandedAsStored: ReadonlyMap<ChatPart, ChatPart>;
  /** The stored arguments of each call the run did not take further, by id. */
  callArguments: ReadonlyMap<string, CallArguments>;
  /** The stored arguments of every call whose arguments stayed unchanged
   *  (prepared or canonical), by id. */
  unchangedCallArguments: ReadonlyMap<string, CallArguments>;
  /** Every call id whose stored arguments were kept unchanged (prepared or not). */
  unchangedCallIds: ReadonlySet<string>;
};

/** Preparing an answer for a run maps its parts one to one. */
const copiesOf = ({ handed, stored }: ContinuedAnswer): PartCopies[] => {
  if (handed.parts.length !== stored.parts.length) {
    panic("A run was handed its answer with parts missing or added");
  }
  return stored.parts.map((part, index) => {
    const copy = handed.parts.at(index);
    if (copy?.type !== part.type) {
      return panic("A run was handed its answer with its parts reordered");
    }
    return { handed: normalizeChatPartForPersistence(copy), stored: part };
  });
};

/** The call a part is, or answers. */
export const callIdOf = (part: ChatPart): string | undefined => {
  if (part.type === "tool-call") {
    return part.id;
  }
  return part.type === "tool-result" ? part.toolCallId : undefined;
};

/** Which copies a run's part can come from; only calls name their parts. */
const copyKeyOf = (part: ChatPart): string =>
  `${part.type}:${callIdOf(part) ?? ""}`;

/** Preparing the part changed it, so the run's copy is not the stored one. */
const isPrepared = ({ handed, stored }: PartCopies): boolean =>
  !deepEquals(handed, stored);

/** A run that lost its admission before it began ends with the stored answer
 *  itself, not with the copy it was handed. */
const isLeftByRun = (part: ChatPart, { handed, stored }: PartCopies) =>
  deepEquals(part, handed) || deepEquals(part, stored);

const hasUnchangedStoredArguments = (
  call: ChatToolCallPart,
  copies: PartCopies | undefined,
): copies is PartCopies & {
  handed: ChatToolCallPart;
  stored: ChatToolCallPart;
} =>
  copies?.handed.type === "tool-call" &&
  copies.stored.type === "tool-call" &&
  copies.stored.input !== undefined &&
  (call.arguments === copies.handed.arguments ||
    call.arguments === copies.stored.arguments);

/**
 * The stored arguments of a run's call, when preparing the call had changed it
 * and the run holds the ones it was handed, or the stored ones as
 * `isLeftByRun` allows. A call stored before its arguments could be read has
 * none to keep: the run read them.
 */
const storedArgumentsOf = (
  call: ChatToolCallPart,
  copies: PartCopies | undefined,
): CallArguments | undefined =>
  hasUnchangedStoredArguments(call, copies) && isPrepared(copies)
    ? { arguments: copies.stored.arguments, input: copies.stored.input }
    : undefined;

/**
 * Finds the copies a run's parts came from. A run changes the parts it was
 * handed in place and adds behind them, so the copies of one key are met in
 * their order: a part that equals none left is the next one, changed, or new.
 */
const createCopyReader = (copies: readonly PartCopies[]) => {
  const byKey = Map.groupBy(copies, ({ stored }) => copyKeyOf(stored));
  return {
    /** The next copies of a part's key, whatever the run did with them. */
    next: (part: ChatPart): PartCopies | undefined =>
      byKey.get(copyKeyOf(part))?.at(0),
    /** The copies of a part the run left; the ones it skips are spent. */
    takeLeft: (part: ChatPart): PartCopies | undefined => {
      const waiting = arrayOrEmpty(byKey.get(copyKeyOf(part)));
      const index = waiting.findIndex((copy) => isLeftByRun(part, copy));
      const spent = waiting.splice(0, index === -1 ? 1 : index + 1);
      return index === -1 ? undefined : spent.at(-1);
    },
  };
};

/**
 * What of `parts`, the message a run ended with, the thread already stores. A
 * part the run left as it was handed says nothing new, so the stored one
 * stands for it, and the preparation stays out of the thread. A part it
 * changed is the run's; a call it only added an output to keeps the stored
 * arguments. A part that preparing left alone is the stored one already; only
 * its results are listed, for the text that restating one would replace.
 */
export const storedShareOf = (
  answer: ContinuedAnswer,
  parts: readonly ChatPart[],
): StoredShare => {
  const reader = createCopyReader(copiesOf(answer));
  const changedCallIds = new Set<string>();
  const leftParts = new Map<ChatPart, PartCopies>();
  const grownTextPrefixes = new Map<ChatPart, string>();
  const callArguments = new Map<string, CallArguments>();
  const unchangedCallArguments = new Map<string, CallArguments>();
  const unchangedCallIds = new Set<string>();
  const seenCallIds = new Set<string>();
  for (const part of parts) {
    const candidate = reader.next(part);
    if (part.type === "tool-call") {
      // A second call under an id is refused, whatever became of the first.
      if (seenCallIds.has(part.id)) {
        continue;
      }
      seenCallIds.add(part.id);
      if (hasUnchangedStoredArguments(part, candidate)) {
        unchangedCallIds.add(part.id);
        unchangedCallArguments.set(part.id, {
          arguments: candidate.stored.arguments,
          input: candidate.stored.input,
        });
      }
      const storedArguments = storedArgumentsOf(part, candidate);
      if (storedArguments !== undefined) {
        callArguments.set(part.id, storedArguments);
      }
    }
    const left = reader.takeLeft(part);
    const callId = callIdOf(part);
    if (left === undefined && callId !== undefined) {
      changedCallIds.add(callId);
    }
    if (left !== undefined) {
      leftParts.set(part, left);
    } else if (
      candidate !== undefined &&
      !isPrepared(candidate) &&
      (part.type === "text" || part.type === "thinking") &&
      candidate.stored.type === part.type &&
      part.content.startsWith(candidate.stored.content) &&
      part.content.length > candidate.stored.content.length
    ) {
      grownTextPrefixes.set(part, candidate.stored.content);
    }
  }
  const storedParts = new Map<ChatPart, ChatPart>();
  const unchangedParts = new Map<ChatPart, ChatPart>();
  const resultsHandedAsStored = new Map<ChatPart, ChatPart>();
  for (const [part, copies] of leftParts) {
    // A result says what its call returned, so it changes with its call.
    if (part.type === "tool-result" && changedCallIds.has(part.toolCallId)) {
      continue;
    }
    unchangedParts.set(part, copies.stored);
    if (isPrepared(copies)) {
      storedParts.set(part, copies.stored);
    } else if (part.type === "tool-result") {
      resultsHandedAsStored.set(part, copies.stored);
    }
  }
  return {
    changedCallIds,
    parts: storedParts,
    unchangedParts,
    grownTextPrefixes,
    resultsHandedAsStored,
    callArguments,
    unchangedCallArguments,
    unchangedCallIds,
  };
};

/** What the thread stores of a run's answer, and how its row words links. */
export type StoredParts = {
  share: StoredShare;
  refEncoding: ChatRefEncoding | undefined;
};

/** Whether the stored row holds canonical links, so none is resolved again. */
export const isCanonicalStored = (
  stored: StoredParts | undefined,
): stored is StoredParts =>
  stored?.refEncoding === CHAT_REF_ENCODING.PERSISTED_RESOURCE_REFS_V2;

type ResolvedPart =
  /** The thread stores the part; it stands as stored. */
  | { type: "stored"; part: ChatPart }
  /** The run's part, with only what the run added to it resolved. */
  | { type: "resolved"; part: ChatPart };

/**
 * Resolves the refs of one part of a run's answer, leaving what the thread
 * already stores of it as it stands. What is stored and what a viewer is shown
 * of a continued answer are both resolved here, so they cannot disagree.
 */
export const resolveAnswerPart = ({
  part,
  resolvePart,
  resolveText,
  stored,
}: {
  part: ChatPart;
  resolvePart: (part: ChatPart) => ChatPart;
  resolveText: (text: string) => string;
  /** Absent when the run started the answer. */
  stored: StoredParts | undefined;
}): ResolvedPart => {
  if (stored === undefined) {
    return { type: "resolved", part: resolvePart(part) };
  }
  const { share } = stored;
  const canonical = isCanonicalStored(stored);
  const standing =
    share.parts.get(part) ??
    (canonical ? share.unchangedParts.get(part) : undefined);
  if (standing !== undefined) {
    return { type: "stored", part: standing };
  }
  const grownPrefix = canonical ? share.grownTextPrefixes.get(part) : undefined;
  if (
    grownPrefix !== undefined &&
    (part.type === "text" || part.type === "thinking")
  ) {
    const added = part.content.slice(grownPrefix.length);
    return {
      type: "resolved",
      part: { ...part, content: `${grownPrefix}${resolveText(added)}` },
    };
  }
  const keptArguments =
    part.type === "tool-call"
      ? (canonical ? share.unchangedCallArguments : share.callArguments).get(
          part.id,
        )
      : undefined;
  if (part.type !== "tool-call" || keptArguments === undefined) {
    return { type: "resolved", part: resolvePart(part) };
  }
  const resolved = resolvePart({ ...part, arguments: "{}", input: undefined });
  return {
    type: "resolved",
    part:
      resolved.type === "tool-call"
        ? { ...resolved, ...keptArguments }
        : resolved,
  };
};
