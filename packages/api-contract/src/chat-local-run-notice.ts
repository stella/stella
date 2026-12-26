import { panic } from "better-result";
import * as v from "valibot";

import { apiDateTimeSchema } from "./api-date";

// A leaf: the computer's sidecar writes a notice, the server keeps it on the
// answer, and the web and the phone read it without the runner protocol.

/**
 * What a run on the member's computer says about itself that is neither part
 * of the answer nor a failure: the turn goes on. A notice names a condition,
 * never the harness's own text, so it carries no path, key or setting from
 * the member's machine.
 *
 * - `retrying`: a model request failed in a way the harness retries on its
 *   own. `attempt` and `maxAttempts` are the harness's count where it gives
 *   one. `status` follows the condition: `retrying` while it lasts,
 *   `recovered` once the harness made progress again, `ended` when the turn
 *   ended still retrying (its failure or stop then says what happened).
 * - `config_warning`: the harness warned about its own configuration on the
 *   computer and ran on.
 * - `agent_notice`: the agent the harness runs reported a problem of its own
 *   (a warning or an error, not its settings) and the turn went on.
 * - `capability_unavailable`: something the turn was offered could not be
 *   started for it (the browser's server, the member's skills), so the agent
 *   works without it.
 * - `approval_not_shown`: an action was more than an approval can show (its
 *   files, its command), or the harness did not name its files, so it was
 *   declined unasked.
 * - `approval_changed`: an action changed after the member was asked about
 *   it, so their approval was not given to it.
 * - `sign_in_ending`: the harness's sign-in on the computer ends soon, at
 *   some instant from `from` to `until`; the member signs in again before
 *   then.
 *
 * A later kind is added to this union, and every reader then has to decide
 * how it reads.
 */
export const CHAT_LOCAL_RUN_NOTICE_KINDS = [
  "retrying",
  "config_warning",
  "agent_notice",
  "capability_unavailable",
  "approval_not_shown",
  "approval_changed",
  "sign_in_ending",
] as const;
export type ChatLocalRunNoticeKind =
  (typeof CHAT_LOCAL_RUN_NOTICE_KINDS)[number];

export const CHAT_LOCAL_RUN_RETRY_STATUSES = [
  "retrying",
  "recovered",
  "ended",
] as const;
export type ChatLocalRunRetryStatus =
  (typeof CHAT_LOCAL_RUN_RETRY_STATUSES)[number];

/** What a turn may be offered and then find unavailable. */
export const CHAT_LOCAL_RUN_NOTICE_CAPABILITIES = [
  "browser",
  "skills",
] as const;
export type ChatLocalRunNoticeCapability =
  (typeof CHAT_LOCAL_RUN_NOTICE_CAPABILITIES)[number];

/** The harness's own retry count: bounded, so a desktop cannot inflate it. */
const attemptSchema = v.nullable(
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)),
);

export const chatLocalRunNoticeSchema = v.variant("kind", [
  v.strictObject({
    kind: v.literal("retrying"),
    status: v.picklist(CHAT_LOCAL_RUN_RETRY_STATUSES),
    attempt: attemptSchema,
    maxAttempts: attemptSchema,
  }),
  v.strictObject({ kind: v.literal("config_warning") }),
  v.strictObject({ kind: v.literal("agent_notice") }),
  v.strictObject({ kind: v.literal("approval_not_shown") }),
  v.strictObject({ kind: v.literal("approval_changed") }),
  v.strictObject({
    kind: v.literal("capability_unavailable"),
    capability: v.picklist(CHAT_LOCAL_RUN_NOTICE_CAPABILITIES),
  }),
  v.strictObject({
    kind: v.literal("sign_in_ending"),
    from: apiDateTimeSchema,
    until: apiDateTimeSchema,
  }),
]);
export type ChatLocalRunNotice = v.InferOutput<typeof chatLocalRunNoticeSchema>;

/**
 * How a computer says its agent went quiet: `silent` once nothing came from
 * it for a while though nothing is known to hold it up (no tool runs, no
 * request waits on the member), `over` when it is heard again. The turn goes
 * on either way.
 */
const desktopRunnerSilenceSchema = v.strictObject({
  kind: v.literal("silent"),
  status: v.picklist(["silent", "over"]),
});

/** What a computer's sidecar may report: a notice, or its agent's silence. */
export const desktopRunnerNoticeSchema = v.variant("kind", [
  ...chatLocalRunNoticeSchema.options,
  desktopRunnerSilenceSchema,
]);
export type DesktopRunnerNotice = v.InferOutput<
  typeof desktopRunnerNoticeSchema
>;

/**
 * The CUSTOM stream event a computer's sidecar reports a notice with, its
 * value one `DesktopRunnerNotice`. The server keeps a notice on the answer
 * (`CHAT_LOCAL_RUN_NOTICES_METADATA_KEY`) and a silence only while it lasts
 * (`CHAT_LOCAL_RUN_SILENCE_METADATA_KEY`); the event itself goes no further.
 */
export const DESKTOP_RUNNER_NOTICE_EVENT = "desktop-runner.notice";

/**
 * Which notices are the same condition: one line per key. A retry collapses
 * into one line that updates; a config warning, an agent's notice, a
 * missing capability or a sign-in that ends soon is said once per run.
 */
export const chatLocalRunNoticeKey = (notice: ChatLocalRunNotice): string => {
  switch (notice.kind) {
    case "retrying":
    case "config_warning":
    case "agent_notice":
    case "approval_not_shown":
    case "approval_changed":
    case "sign_in_ending":
      return notice.kind;
    case "capability_unavailable":
      return `${notice.kind}:${notice.capability}`;
    default:
      notice satisfies never;
      return panic("Unknown local run notice");
  }
};

/** Most notices one answer names: one per key. */
export const CHAT_LOCAL_RUN_MAX_NOTICES =
  CHAT_LOCAL_RUN_NOTICE_KINDS.length -
  1 +
  CHAT_LOCAL_RUN_NOTICE_CAPABILITIES.length;

const sameNotice = (a: ChatLocalRunNotice, b: ChatLocalRunNotice) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * `notices` with `notice` taken in, or `null` when that changes nothing. A
 * notice replaces the one of its key in place (a retry's next attempt, its
 * recovery, a new retry after one recovered). A list already holding one
 * notice per key takes no new key.
 */
export const withChatLocalRunNotice = (
  notices: readonly ChatLocalRunNotice[],
  notice: ChatLocalRunNotice,
): readonly ChatLocalRunNotice[] | null => {
  const key = chatLocalRunNoticeKey(notice);
  const index = notices.findIndex(
    (held) => chatLocalRunNoticeKey(held) === key,
  );
  if (index === -1) {
    return notices.length >= CHAT_LOCAL_RUN_MAX_NOTICES
      ? null
      : [...notices, notice];
  }
  const held = notices[index];
  if (held === undefined || sameNotice(held, notice)) {
    return null;
  }
  return notices.map((each, at) => (at === index ? notice : each));
};

/**
 * `notices` with a retry still under way settled as `ended`, or `null` when
 * none is: the run ended, so nothing is being retried any more.
 */
export const endedChatLocalRunNotices = (
  notices: readonly ChatLocalRunNotice[],
): readonly ChatLocalRunNotice[] | null =>
  notices.some(
    (notice) => notice.kind === "retrying" && notice.status === "retrying",
  )
    ? notices.map((notice) =>
        notice.kind === "retrying" && notice.status === "retrying"
          ? { ...notice, status: "ended" }
          : notice,
      )
    : null;

/**
 * Message metadata: every notice the answer's run gave, each in its latest
 * state. The stream restates the whole list on each change (a stream
 * processor merges metadata key by key) and the stored answer keeps it, so a
 * live answer and a reloaded one read the same.
 */
export const CHAT_LOCAL_RUN_NOTICES_METADATA_KEY = "localRunNotices";

/**
 * Message metadata of a live answer: `CHAT_LOCAL_RUN_SILENT` while the
 * run's agent is silent, `null` once it is not. Never stored.
 *
 * A key of its own, not a kind of notice: a client from before the list was
 * read entry by entry shows none of a list that holds a kind it does not
 * know, which would hide what the member has to act on (a sign-in that
 * ends). Such a client also takes an update without the list for the start of
 * a text, so the two keys are always sent together.
 */
export const CHAT_LOCAL_RUN_SILENCE_METADATA_KEY = "localRunSilence";
export const CHAT_LOCAL_RUN_SILENT = "silent";
export type ChatLocalRunSilence = typeof CHAT_LOCAL_RUN_SILENT | null;

const metadataValue = (metadata: unknown, key: string): unknown =>
  typeof metadata === "object" && metadata !== null
    ? Reflect.get(metadata, key)
    : undefined;

/** Whether a live answer's metadata says its run's agent is silent. */
export const isChatLocalRunSilent = (metadata: unknown): boolean =>
  metadataValue(metadata, CHAT_LOCAL_RUN_SILENCE_METADATA_KEY) ===
  CHAT_LOCAL_RUN_SILENT;

type ChatLocalRunNoticesRead = {
  notices: readonly ChatLocalRunNotice[];
  /** Entries this reader does not know: a newer server wrote them. */
  unread: number;
};

/**
 * The notices a message's metadata names, and how many of its entries do not
 * read: each is skipped by itself, so it hides none of the others.
 */
export const readChatLocalRunNotices = (
  metadata: unknown,
): ChatLocalRunNoticesRead => {
  const listed = metadataValue(metadata, CHAT_LOCAL_RUN_NOTICES_METADATA_KEY);
  if (listed === undefined) {
    return { notices: [], unread: 0 };
  }
  if (!Array.isArray(listed)) {
    return { notices: [], unread: 1 };
  }
  const notices = listed.flatMap((entry: unknown) => {
    const parsed = v.safeParse(chatLocalRunNoticeSchema, entry);
    return parsed.success ? [parsed.output] : [];
  });
  return {
    notices: notices.slice(0, CHAT_LOCAL_RUN_MAX_NOTICES),
    unread: listed.length - notices.length,
  };
};

/** The notices of `readChatLocalRunNotices`, for a reader with no telemetry. */
export const chatLocalRunNoticesOf = (
  metadata: unknown,
): readonly ChatLocalRunNotice[] => readChatLocalRunNotices(metadata).notices;

/**
 * Whether a notice still has something to say: a retry that ended with its
 * turn says nothing beside the turn's own failure or stop.
 */
export const isChatLocalRunNoticeShown = (
  notice: ChatLocalRunNotice,
): boolean => notice.kind !== "retrying" || notice.status !== "ended";
