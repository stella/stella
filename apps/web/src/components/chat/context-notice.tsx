import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type ChatLocalRunNotice,
  type ChatLocalRunNoticeCapability,
  chatLocalRunNoticeKey,
  isChatLocalRunSilent,
  readChatLocalRunNotices,
} from "@stll/api-contract/chat-local-run-notice";
import { useMountEffect } from "@stll/ui/effects";

import type { ChatMessageMetadata } from "@/components/chat/chat-ui-tools-types";
import { shownLocalRunNotices } from "@/components/chat/local-run-notices.logic";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { ClientTelemetryError } from "@/lib/errors/telemetry";
import { MEDIUM_DATE_FORMAT } from "@/lib/relative-time";

type AnswerContextNotice = NonNullable<ChatMessageMetadata["contextNotice"]>;

const CONTEXT_NOTICE_KEYS = {
  "history-trimmed": "chat.historyTrimmed",
  "session-not-resumed": "chat.localRun.sessionNotResumed",
} as const satisfies Record<AnswerContextNotice["type"], TranslationKey>;

/**
 * Says what the answer's context left out: the server attaches the notice to
 * the answer while it streams and stores it with the answer, so it reads the
 * same live and after reload.
 */
export const ContextNotice = ({
  metadata,
}: {
  metadata: ChatMessageMetadata | undefined;
}) => {
  const t = useTranslations();
  // `null` is the live stream withdrawing a replaced attempt's notice.
  const notice = metadata?.contextNotice;
  if (notice === undefined || notice === null) {
    return null;
  }
  return (
    <p className="text-muted-foreground max-w-xl py-1 text-xs" role="status">
      {t(CONTEXT_NOTICE_KEYS[notice.type])}
    </p>
  );
};

/**
 * Says that the answer went by an earlier version of the open document. The
 * server stores the number with the answer, so the line keeps naming the
 * version that was read, whatever is open now.
 */
export const AnsweredFromVersionNotice = ({
  metadata,
}: {
  metadata: ChatMessageMetadata | undefined;
}) => {
  const t = useTranslations();
  const version = metadata?.answeredFromVersion;
  if (version === undefined) {
    return null;
  }
  return (
    <p className="text-muted-foreground max-w-xl py-1 text-xs" role="status">
      {t("chat.answeredFromVersion", { version: String(version) })}
    </p>
  );
};

/** Stands above the question from which the chat goes on with another version
 *  of the document; `undefined` where the version stays the same. */
export const VersionChangeNotice = ({
  version,
}: {
  version: number | undefined;
}) => {
  const t = useTranslations();
  if (version === undefined) {
    return null;
  }
  return (
    <p className="text-muted-foreground py-1 text-center text-xs">
      {t("chat.versionFromHere", { version: String(version) })}
    </p>
  );
};

/**
 * Names the files a local run could not share. The server stores them with the
 * answer and the live stream carries the same list, so it reads the same live
 * and after reload.
 */
export const LocalRunFilesNotSharedNotice = ({
  metadata,
}: {
  metadata: ChatMessageMetadata | undefined;
}) => {
  const t = useTranslations();
  const fileNames = metadata?.localRunFilesNotShared;
  if (fileNames === undefined || fileNames.length === 0) {
    return null;
  }
  return (
    <p className="text-muted-foreground max-w-xl py-1 text-xs" role="status">
      {t("chat.localRun.filesNotShared", {
        fileNames: fileNames.join(", "),
      })}
    </p>
  );
};

/** What each capability the run went without reads as. */
const CAPABILITY_UNAVAILABLE_KEYS = {
  browser: "chat.localRun.notices.browserUnavailable",
  skills: "chat.localRun.notices.skillsUnavailable",
} as const satisfies Record<ChatLocalRunNoticeCapability, TranslationKey>;

/** One notice in the member's words; `null` for one with nothing to say. */
const useNoticeText = () => {
  const t = useTranslations();
  const format = useFormatter();
  const day = (instant: string) =>
    format.dateTime(new Date(instant), MEDIUM_DATE_FORMAT);
  return (notice: ChatLocalRunNotice): string | null => {
    switch (notice.kind) {
      case "retrying":
        switch (notice.status) {
          case "retrying":
            return notice.attempt === null || notice.maxAttempts === null
              ? t("chat.localRun.notices.retrying")
              : t("chat.localRun.notices.retryingAttempt", {
                  attempt: notice.attempt,
                  maxAttempts: notice.maxAttempts,
                });
          case "recovered":
            return t("chat.localRun.notices.recovered");
          case "ended":
            // The turn's own failure or stop says what became of it.
            return null;
          default:
            notice.status satisfies never;
            return panic("Unknown retry status");
        }
      case "config_warning":
        return t("chat.localRun.notices.configWarning");
      case "agent_notice":
        return t("chat.localRun.notices.agentNotice");
      case "approval_not_shown":
        return t("chat.localRun.notices.approvalNotShown");
      case "approval_changed":
        return t("chat.localRun.notices.approvalChanged");
      case "capability_unavailable":
        return t(CAPABILITY_UNAVAILABLE_KEYS[notice.capability]);
      case "sign_in_ending":
        return t("chat.localRun.notices.signInEnding", {
          from: day(notice.from),
          until: day(notice.until),
        });
      default:
        notice satisfies never;
        return panic("Unknown local run notice");
    }
  };
};

/** Reports, once per mount, notices this version of the page does not know. */
const UnreadNotices = () => {
  const analytics = useAnalytics();
  useMountEffect(() => {
    analytics.captureError(
      new ClientTelemetryError({
        area: "chat-local-run",
        message: "An answer names local run notices the page cannot read",
      }),
      {
        fingerprintKey: "LocalRunNotices:unread",
        scope: { type: "handler", handlerId: "LocalRunNotices:unread" },
        context: { type: "detached", operation: "chat.local-run-notices.read" },
      },
    );
  });
  return null;
};

/**
 * What the answer's local run said about itself while it went on: a retry of
 * the model, a warning about the agent's settings, a problem the agent
 * reported, a capability it went without. Quiet lines, not errors: the
 * server keeps each one updated on the answer (one line per condition; a
 * retry that recovers reads as recovered,
 * one that ended with its turn reads as nothing), so the answer reads the
 * same live and after reload. Once the turn is no longer running, a retry
 * the stream left under way (a stop cut it off) reads as ended, as the
 * stored answer has it. An agent that is silent says so last, only while the
 * turn runs.
 *
 * The polite live region is mounted with the answer, empty, so the first
 * notice is announced as a change; it lays out nothing, and the visible
 * lines beside it are not read a second time.
 */
export const LocalRunNotices = ({
  isTurnActive,
  metadata,
}: {
  isTurnActive: boolean;
  metadata: ChatMessageMetadata | undefined;
}) => {
  const t = useTranslations();
  const text = useNoticeText();
  const lines = shownLocalRunNotices(metadata, isTurnActive).flatMap(
    (notice) => {
      const shown = text(notice);
      return shown === null
        ? []
        : [{ key: chatLocalRunNoticeKey(notice), text: shown }];
    },
  );
  if (isTurnActive && isChatLocalRunSilent(metadata)) {
    lines.push({ key: "silent", text: t("chat.localRun.notices.silent") });
  }
  return (
    <>
      {readChatLocalRunNotices(metadata).unread > 0 ? <UnreadNotices /> : null}
      <span aria-live="polite" className="sr-only" role="status">
        {lines.map((line) => line.text).join(" ")}
      </span>
      {lines.length === 0 ? null : (
        <div aria-hidden="true">
          {lines.map((line) => (
            <p
              className="text-muted-foreground max-w-xl py-1 text-xs"
              key={line.key}
            >
              {line.text}
            </p>
          ))}
        </div>
      )}
    </>
  );
};
