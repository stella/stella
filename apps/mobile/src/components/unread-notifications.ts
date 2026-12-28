import { useRef, useState } from "react";

import { Result } from "better-result";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { useChangeListener } from "@/components/changes";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { readUnreadNotificationCount } from "@/state/notifications";

/**
 * How many items hold unread notifications, read on sign-in and again
 * whenever the event stream says they changed. A read that fails keeps the
 * last count; before the first one, and signed out, there is none to show.
 */
export const useUnreadNotifications = (): number => {
  const { end, state } = useSession();
  const source = state.status === "signed-in" ? state.source : null;
  const [counted, setCounted] = useState<{
    count: number;
    source: AccessTokenSource;
  } | null>(null);
  // Each read is numbered; only the newest one's answer is shown.
  const reads = useRef(0);
  const read = useLatestCallback(async () => {
    if (source === null) {
      return;
    }
    reads.current += 1;
    const asked = reads.current;
    const result = await readUnreadNotificationCount({ fetch, source });
    if (asked !== reads.current) {
      return;
    }
    if (Result.isOk(result)) {
      setCounted({ count: result.value, source });
    } else if (result.error._tag === "SignedOutError") {
      end(source);
    }
  });
  useExternalSyncEffect(() => {
    void read();
  }, [read, source]);
  useChangeListener(["notifications"], () => {
    void read();
  });
  return counted !== null && counted.source === source ? counted.count : 0;
};
