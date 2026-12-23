import { Fragment, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Separator } from "@stll/ui/separator";

import {
  isPermissionsSnapshot,
  PERMISSION_REFRESH_MS,
} from "../shared/permissions";
import type { Permission, PermissionsSnapshot } from "../shared/permissions";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { DesktopTelemetryWindow } from "../telemetry/desktop-telemetry";
import { PermissionRow } from "./PermissionRow";
import type { PermissionRowMedia } from "./PermissionRow";

/** Draws a granted permission's row where it opens a choice, from the row
 *  it replaces. */
type GrantedPermissionRow = (
  row: PermissionsSnapshot["rows"][number],
  usual: ReactElement,
) => ReactNode;

type GrantedPermissionRows = Partial<Record<Permission, GrantedPermissionRow>>;

/**
 * Live status of the system permissions the app needs on this computer. It
 * re-reads while visible because the changes happen in system settings,
 * which notify no one.
 */
export const PermissionsSection = ({
  descriptions,
  granted,
  media = "system",
  onRows,
  only,
  window: telemetryWindow,
}: {
  /** What each permission is for, where one feature asks for it. */
  descriptions?: Partial<Record<Permission, string>>;
  /** What a granted permission's row becomes, such as the choice of a
   *  microphone. */
  granted?: GrantedPermissionRows;
  media?: PermissionRowMedia;
  /** Hears every reading, for a picture that follows it. */
  onRows?: (rows: PermissionsSnapshot["rows"]) => void;
  /** The rows to show, in this order; all of them when absent. */
  only?: readonly Permission[];
  window: DesktopTelemetryWindow;
}) => {
  const [snapshot, setSnapshot] = useState<PermissionsSnapshot | null>(null);
  const accept = useLatestCallback((next: PermissionsSnapshot) => {
    setSnapshot(next);
    onRows?.(next.rows);
  });
  const [failed, setFailed] = useState(false);
  // Polls, focus, visibility and user actions read concurrently; only the
  // most recently issued read may set the snapshot, so a slow older read
  // cannot overwrite a newer one.
  const latestRead = useRef(0);

  useExternalSyncEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    const refresh = async () => {
      latestRead.current += 1;
      const read = latestRead.current;
      const result = await Result.tryPromise(async () =>
        invoke<unknown>("permissions_get_snapshot"),
      );
      if (disposed) {
        return;
      }
      // One pending poll at a time, however many reads overlapped.
      window.clearTimeout(timer);
      if (document.visibilityState === "visible") {
        timer = window.setTimeout(() => {
          void refresh();
        }, PERMISSION_REFRESH_MS);
      }
      if (read !== latestRead.current) {
        return;
      }
      if (Result.isError(result) || !isPermissionsSnapshot(result.value)) {
        reportPermissionsFailure(telemetryWindow);
        setFailed(true);
        return;
      }
      setFailed(false);
      accept(result.value);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    };
    void refresh();
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [accept, telemetryWindow]);

  const apply = async (run: () => Promise<unknown>) => {
    const result = await Result.tryPromise(run);
    if (Result.isError(result)) {
      reportPermissionsFailure(telemetryWindow);
      setFailed(true);
      return;
    }
    // Taken once the action has finished, so a poll issued while it ran
    // (for example during a system prompt) cannot win with the old state.
    latestRead.current += 1;
    const read = latestRead.current;
    const next = isPermissionsSnapshot(result.value)
      ? Result.ok(result.value)
      : await Result.tryPromise(async () =>
          invoke<unknown>("permissions_get_snapshot"),
        );
    if (read !== latestRead.current) {
      return;
    }
    if (Result.isOk(next) && isPermissionsSnapshot(next.value)) {
      accept(next.value);
    }
  };

  return (
    <PermissionsContent
      apply={apply}
      descriptions={descriptions}
      failed={failed}
      granted={granted}
      media={media}
      snapshot={
        snapshot && only
          ? {
              // In the order asked for, such as the microphone before the
              // Accessibility that types what it heard.
              rows: only.flatMap((permission) =>
                snapshot.rows.filter((row) => row.permission === permission),
              ),
            }
          : snapshot
      }
    />
  );
};

type PermissionsContentProps = {
  descriptions: Partial<Record<Permission, string>> | undefined;
  failed: boolean;
  granted: GrantedPermissionRows | undefined;
  apply: (run: () => Promise<unknown>) => Promise<void>;
  media: PermissionRowMedia;
  snapshot: PermissionsSnapshot | null;
};

const PermissionsContent = ({
  apply,
  descriptions,
  failed,
  granted,
  media,
  snapshot,
}: PermissionsContentProps) => {
  const t = useTranslations("settings");
  return (
    <>
      {snapshot?.rows.map((row, index) => {
        const usual = (
          <PermissionRow
            description={descriptions?.[row.permission]}
            media={media}
            onOpenSettings={() => {
              void apply(async () =>
                invoke("permissions_open_settings", {
                  permission: row.permission,
                }),
              );
            }}
            onRequest={() => {
              void apply(async () =>
                invoke<unknown>("permissions_request", {
                  permission: row.permission,
                }),
              );
            }}
            onTurnOff={() => {
              void apply(async () =>
                invoke<boolean>("set_autostart", { enabled: false }),
              );
            }}
            row={row}
          />
        );
        const whenGranted =
          row.status === "granted" ? granted?.[row.permission] : undefined;
        return (
          <Fragment key={row.permission}>
            {index > 0 ? <Separator /> : null}
            {whenGranted ? whenGranted(row, usual) : usual}
          </Fragment>
        );
      })}
      {failed ? (
        <p
          className="text-destructive-foreground border-t px-4 py-3 text-sm"
          role="alert"
        >
          {t("errorPermissions")}
        </p>
      ) : null}
    </>
  );
};

function reportPermissionsFailure(window: DesktopTelemetryWindow) {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.permissionsUpdate,
    window,
  });
}
