import { useRef } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  parseDesktopEditSessionRealtimeEvent,
  REALTIME_EVENT_TYPE,
} from "@stll/api-contract";
import { SSE_SILENCE_BOUND_MS } from "@stll/api-contract/sse-heartbeat";
import { fetchWithTimeout } from "@stll/fetch";
import { iterateBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { getAnalytics } from "@/lib/analytics/provider";
import { apiUrl } from "@/lib/api-url";
import { detached } from "@/lib/detached";
import { readSSEEventChunks } from "@/lib/sse-events";

import type { EditSession } from "./use-edit-session";
import { useEndedSession } from "./use-ended-session";

const RECONNECT_MS = 3000;

/** Follows what others and the server say about the open session. */
export const useDocxSessionEvents = (
  editSession: Pick<EditSession, "releaseEnded" | "state">,
  finish: () => Promise<boolean>,
) => {
  useEndedSession(editSession, finish);
  const { state } = editSession;
  const t = useTranslations();
  const sessionId = state.status === "editing" ? state.draft.sessionId : null;
  const token = state.status === "editing" ? state.sessionToken : null;
  const lastRequest = useRef<string | null>(null);
  const release = useLatestCallback(async (owner: string) => {
    if (state.status === "editing" && state.draft.sessionId === owner) {
      await finish();
    }
  });
  const ask = useLatestCallback(
    ({
      requestedAt,
      requestedBy,
    }: {
      requestedAt: string;
      requestedBy: string;
    }) => {
      if (state.status !== "editing" || requestedAt === lastRequest.current) {
        return;
      }
      lastRequest.current = requestedAt;
      const owner = state.draft.sessionId;
      stellaToast.add({
        title: t("workspaces.files.desktopEdit.takeoverRequested", {
          name: requestedBy,
          file: state.fileName,
        }),
        type: "info",
        action: {
          label: t("workspaces.files.desktopEdit.releaseLock"),
          onClick: () =>
            detached(release(owner), "docx.release-requested-lock"),
        },
      });
    },
  );
  useExternalSyncEffect(() => {
    if (!sessionId || !token) {
      return undefined;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      const outcome = await Result.tryPromise(async () => {
        const response = await fetchWithTimeout(
          apiUrl(`/desktop-edit-sessions/${sessionId}/events`),
          {
            timeout: { type: "headers", ms: 15_000 },
            signal,
            headers: { authorization: `Bearer ${token}` },
          },
        );
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return response.status >= 500;
        }
        await readSSEEventChunks(
          iterateBodyWithIdleDeadline(response, {
            idleMs: SSE_SILENCE_BOUND_MS,
            signal,
          }),
          ({ data }) => {
            const event = parseDesktopEditSessionRealtimeEvent(
              JSON.parse(data),
            );
            if (
              event?.type === REALTIME_EVENT_TYPE.TAKEOVER_REQUESTED &&
              !signal.aborted
            ) {
              ask(event.data);
            }
            return !signal.aborted;
          },
        );
        return true;
      });
      if (signal.aborted) {
        return;
      }
      if (Result.isError(outcome)) {
        getAnalytics().captureError(outcome.error, {
          fingerprintKey: "docx:session-events",
          scope: { type: "handler", handlerId: "docx.session-events" },
        });
      } else if (!outcome.value) {
        return;
      }
      retry = setTimeout(
        () => detached(connect(), "docx.reconnect-session-events"),
        RECONNECT_MS,
      );
    };
    detached(connect(), "docx.session-events");
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [sessionId, token, ask]);
};
