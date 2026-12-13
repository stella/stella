import { useState } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { useLatestCallback } from "@stll/ui/effects";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import type { AnswerEditProposal } from "./answer-edit-api";
import {
  AnswerEditFrame,
  AnswerEditNotice,
  AnswerEditPanel,
} from "./answer-edit-panel";
import type { AnswerFormatPanelProps } from "./answer-format-panel";
import { formatAnswerSpan } from "./markdown-format.logic";
import type {
  AnswerFormatAction,
  AnswerFormatUnsupportedReason,
} from "./markdown-format.logic";

export const AnswerFormatProposal = ({
  anchor,
  selection,
  action,
  threadId,
  disabled,
  onCancel,
  onAnswerEdited,
}: Omit<AnswerFormatPanelProps, "entry"> & { action: AnswerFormatAction }) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const [refreshError, setRefreshError] = useState(false);
  const cancelStale = () =>
    detached(
      (async () => {
        const refreshed = await Result.tryPromise({
          try: onAnswerEdited,
          catch: (error) => error,
        });
        if (Result.isError(refreshed)) {
          getAnalytics().captureError(refreshed.error, {
            fingerprintKey: "AnswerFormatProposal.refresh:failure",
            scope: {
              type: "handler",
              handlerId: "AnswerFormatProposal.refresh:failure",
            },
          });
          setRefreshError(true);
          return;
        }
        onCancel();
      })(),
      "answer-format.refresh",
    );
  // One identity for the component's lifetime, so the frame's ref below
  // registers it once; it calls the latest `cancelStale`.
  const onStaleKeyDown = useLatestCallback((event: KeyboardEvent) => {
    if (event.key !== "Escape") {
      return;
    }
    event.preventDefault();
    cancelStale();
  });
  const staleNotice = (
    <AnswerEditFrame
      aria-label={t("chat.answerEdit.textStyle")}
      ref={(node) => {
        if (node === null) {
          return undefined;
        }
        node.focus();
        node.addEventListener("keydown", onStaleKeyDown);
        return () => node.removeEventListener("keydown", onStaleKeyDown);
      }}
    >
      <AnswerEditNotice status="stale" onCancel={cancelStale} />
    </AnswerEditFrame>
  );
  const focusCancelablePanel = (node: HTMLDivElement | null) => {
    if (node === null) {
      return undefined;
    }
    node.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      onCancel();
    };
    node.addEventListener("keydown", onKeyDown);
    return () => node.removeEventListener("keydown", onKeyDown);
  };
  const result = formatAnswerSpan({
    source: selection.source,
    start: selection.start,
    end: selection.end,
    action,
  });
  const query = useQuery(
    resourceQueryOptions(
      queryOptions({
        queryKey: chatKeys.answerSnapshot({
          activeOrganizationId: user.activeOrganizationId,
          userId: user.id,
          threadId,
          messageId: anchor.messageId,
          revision: anchor.baseRevision,
        }),
        queryFn: async ({ signal }) =>
          unwrapApiResponse(
            await api.chat
              .threads({ threadId })
              .messages({ messageId: anchor.messageId })
              .get({ fetch: { signal } }),
          ),
        enabled: result.status === "proposal",
        retry: false,
      }),
      {
        resources: [RESOURCE_TYPE.CHAT_MESSAGE],
        scope: {
          type: "organization",
          organizationId: user.activeOrganizationId,
          userId: user.id,
        },
      },
    ),
  );
  const view = queryView(query);
  useQueryViewError(view, "AnswerFormatProposal:snapshot");
  if (refreshError) {
    return (
      <AnswerEditFrame
        className="w-80 p-2"
        ref={focusCancelablePanel}
        aria-label={t("chat.answerEdit.textStyle")}
      >
        <p role="alert">{t("errors.actionFailed")}</p>
        <Button size="sm" onClick={cancelStale}>
          {t("common.retry")}
        </Button>
      </AnswerEditFrame>
    );
  }
  if (result.status === "unchanged") {
    return null;
  }
  if (result.status === "unsupported") {
    return (
      <AnswerEditFrame
        className="w-80 space-y-2 p-2"
        ref={focusCancelablePanel}
        aria-label={t("chat.answerEdit.textStyle")}
      >
        <p role="alert">{t(UNSUPPORTED_FORMAT_LABEL_KEYS[result.reason])}</p>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
      </AnswerEditFrame>
    );
  }
  switch (view.type) {
    case "pending":
      return (
        <AnswerEditFrame
          className="w-80 p-2"
          ref={focusCancelablePanel}
          aria-label={t("chat.answerEdit.textStyle")}
        >
          <p role="status">{t("common.loading")}</p>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </AnswerEditFrame>
      );
    case "error":
      return (
        <AnswerEditFrame
          className="w-80 space-y-2 p-2"
          ref={focusCancelablePanel}
          aria-label={t("chat.answerEdit.textStyle")}
        >
          <p role="alert">{t("errors.actionFailed")}</p>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => detached(query.refetch(), "answer-format.retry")}
          >
            {t("common.retry")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
        </AnswerEditFrame>
      );
    case "empty":
      return staleNotice;
    case "items": {
      const snapshot = view.items;
      if (snapshot.revision !== anchor.baseRevision) {
        return staleNotice;
      }
      const textPart = snapshot.content.data.at(selection.partIndex);
      if (
        typeof textPart !== "object" ||
        textPart === null ||
        !("type" in textPart) ||
        textPart.type !== "text" ||
        !("content" in textPart) ||
        textPart.content !== selection.source
      ) {
        return staleNotice;
      }
      const start = selection.partOffset + result.start;
      const end = selection.partOffset + result.end;
      const proposal = {
        content: {
          version: 3,
          data: snapshot.content.data.map((part, index) =>
            index === selection.partIndex
              ? {
                  ...textPart,
                  content:
                    selection.source.slice(0, result.start) +
                    result.replacement +
                    selection.source.slice(result.end),
                }
              : part,
          ),
          ...(snapshot.content.metadata === undefined
            ? {}
            : { metadata: snapshot.content.metadata }),
        },
        replacement: result.replacement,
        edit: { ...result.edit, start, end },
      } satisfies AnswerEditProposal;
      return (
        <AnswerEditPanel
          anchor={{
            messageId: anchor.messageId,
            baseRevision: anchor.baseRevision,
            start,
            end,
            selectedSource: result.selectedSource,
          }}
          threadId={threadId}
          disabled={disabled}
          onCancel={onCancel}
          onAnswerEdited={onAnswerEdited}
          initialProposal={proposal}
        />
      );
    }
    default:
      view satisfies never;
      return panic("Unhandled answer snapshot");
  }
};

export const UNSUPPORTED_FORMAT_LABEL_KEYS = {
  ambiguous: "chat.answerEdit.formatUnavailable",
  "no-text": "chat.answerEdit.formatNoText",
  "several-blocks": "chat.answerEdit.linkSingleBlock",
  "unsupported-block": "chat.answerEdit.styleUnsupportedBlock",
  "invalid-url": "chat.answerEdit.invalidUrl",
  "meaning-changed": "chat.answerEdit.formatUnavailable",
  "autolink-label": "chat.answerEdit.autolinkLabel",
} as const satisfies Record<AnswerFormatUnsupportedReason, TranslationKey>;
