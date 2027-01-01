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

const RECONNECT_MS = 3000;

export const useBrowserEditEvents = (
  session: { sessionId: string; sessionToken: string; fileName: string } | null,
  finish: () => Promise<boolean>,
) => {
  const t = useTranslations();
  const sessionId = session?.sessionId;
  const token = session?.sessionToken;
  const lastRequest = useRef<string | null>(null);
  const release = useLatestCallback(async (owner: string) => {
    if (sessionId === owner) {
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
      if (!session || requestedAt === lastRequest.current) {
        return;
      }
      lastRequest.current = requestedAt;
      const owner = session.sessionId;
      stellaToast.add({
        title: t("workspaces.files.desktopEdit.takeoverRequested", {
          name: requestedBy,
          file: session.fileName,
        }),
        type: "info",
        action: {
          label: t("workspaces.files.desktopEdit.releaseLock"),
          onClick: () =>
            detached(release(owner), "browser-edit.release-requested-lock"),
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
          fingerprintKey: "browser-edit:session-events",
          scope: { type: "handler", handlerId: "browser-edit.session-events" },
        });
      } else if (!outcome.value) {
        return;
      }
      retry = setTimeout(
        () => detached(connect(), "browser-edit.reconnect-session-events"),
        RECONNECT_MS,
      );
    };
    detached(connect(), "browser-edit.session-events");
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [sessionId, token, ask]);
};
