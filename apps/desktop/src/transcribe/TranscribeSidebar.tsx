import { invoke } from "@tauri-apps/api/core";
import { useFormatter, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { Heading } from "@stll/ui/heading";
import { PlusIcon, Trash2Icon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DesktopSidebarFooter } from "../shared/DesktopSidebarFooter";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import type { HistoryListItem } from "./transcribe-history";
import {
  PANE_HEADER_HEIGHT,
  RECORDING_HEADER_HEIGHT,
  TRANSCRIPT_COLUMN,
} from "./transcribe-layout";
import { recordingTitle, wholeMinutes } from "./transcribe-logic";
import { useTranscribeAccount } from "./use-transcribe-account";

/** What the window shows beside the list. */
export type Selected =
  { kind: "new" } | { kind: "session" } | { kind: "past"; id: string };

export type HistoryList =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "ready"; items: readonly HistoryListItem[] };

/** The recording being transcribed, or transcribed last, in this window. */
export type SessionRow = {
  fileName: string;
  running: boolean;
  durationMs: number | null;
  /** When it started, in milliseconds since the epoch. */
  startedAt: number;
  /** Once kept, its row in the list is this one. */
  keptId: string | null;
};

const LOADING_ROWS = ["a", "b", "c", "d"] as const;

/** One row: the recording's title over when and how long, drawn inside the
 *  plain button that opens it. A row with actions leaves room for them. */
const RowBody = ({
  title,
  detail,
  current,
  hasActions = false,
}: {
  title: string;
  detail: string;
  current: boolean;
  hasActions?: boolean;
}) => (
  <span
    className={cn(
      "hover:bg-muted-subtle flex min-w-0 flex-col items-start rounded-lg px-2.5 py-2",
      current && "bg-muted",
      hasActions && "pe-9",
    )}
  >
    <TruncatedText className="text-sm font-medium" render={<bdi />}>
      {title}
    </TruncatedText>
    <TruncatedText
      className="text-muted-foreground mt-0.5 text-xs tabular-nums"
      render={<span />}
    >
      {detail}
    </TruncatedText>
  </span>
);

/**
 * The Transcribe window's sidebar: a new transcription, the recording in
 * this window while it runs, then every transcript kept on this computer,
 * newest first.
 */
export const TranscribeSidebar = ({
  list,
  session,
  selected,
  newDisabledReason,
  onNew,
  onOpenSession,
  onOpen,
  onDelete,
  onRetry,
}: {
  list: HistoryList;
  session: SessionRow | null;
  selected: Selected;
  newDisabledReason: string | undefined;
  onNew: () => void;
  onOpenSession: () => void;
  onOpen: (id: string) => void;
  onDelete: (item: HistoryListItem) => void;
  onRetry: () => void;
}) => {
  const t = useTranslations("transcribe");
  const format = useFormatter();
  const account = useTranscribeAccount();
  const detail = (createdAt: number, durationMs: number | null) =>
    [
      format.dateTime(createdAt, { dateStyle: "medium", timeStyle: "short" }),
      durationMs === null
        ? null
        : t("result.minutes", { minutes: wholeMinutes(durationMs) }),
    ]
      .filter((part) => part !== null)
      .join(" · ");
  const items = list.status === "ready" ? list.items : [];
  // Once kept, the session's transcript is its row in the list, which opens
  // the session itself.
  const sessionListed = items.some((item) => item.id === session?.keptId);
  return (
    <aside className={cn(TRANSCRIPT_COLUMN, "border-e")}>
      <nav
        aria-label={t("history.title")}
        className="row-span-2 flex min-h-0 flex-col"
      >
        <div
          data-recording-header=""
          className={cn(
            RECORDING_HEADER_HEIGHT,
            "flex shrink-0 items-center border-b px-3",
          )}
        >
          <Button
            aria-current={selected.kind === "new" ? "page" : undefined}
            className="w-full justify-start"
            disabled={newDisabledReason !== undefined}
            disabledReason={newDisabledReason}
            onClick={onNew}
            size="sm"
            variant={selected.kind === "new" ? "secondary" : "ghost"}
          >
            <PlusIcon aria-hidden="true" />
            {t("history.new")}
          </Button>
        </div>
        <div
          data-pane-header=""
          className={cn(
            PANE_HEADER_HEIGHT,
            "flex shrink-0 items-center border-b px-5.5",
          )}
        >
          <Heading level={2} tone="muted" variant="note">
            {t("history.title")}
          </Heading>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          <ul className="flex flex-col gap-0.5 px-3 pb-3">
            {session === null || sessionListed ? null : (
              <li>
                <Button
                  aria-current={
                    selected.kind === "session" ? "page" : undefined
                  }
                  className="block w-full"
                  onClick={onOpenSession}
                  shape="box"
                  variant="plain"
                >
                  <RowBody
                    current={selected.kind === "session"}
                    detail={
                      session.running
                        ? t("progress.transcribing")
                        : detail(session.startedAt, session.durationMs)
                    }
                    title={recordingTitle(session.fileName)}
                  />
                </Button>
              </li>
            )}
            {items.map((item) => {
              const isSession = item.id === session?.keptId;
              const current = isSession
                ? selected.kind === "session"
                : selected.kind === "past" && selected.id === item.id;
              return (
                <li className="group/row relative" key={item.id}>
                  <EntityActions
                    actions={[
                      {
                        label: t("history.delete"),
                        icon: <Trash2Icon aria-hidden="true" />,
                        variant: "destructive",
                        onClick: () => {
                          onDelete(item);
                        },
                      },
                    ]}
                    label={t("history.actions")}
                  >
                    <Button
                      aria-current={current ? "page" : undefined}
                      className="block w-full"
                      onClick={() => {
                        if (isSession) {
                          onOpenSession();
                        } else {
                          onOpen(item.id);
                        }
                      }}
                      shape="box"
                      variant="plain"
                    >
                      <RowBody
                        current={current}
                        detail={detail(item.createdAt, item.durationMs)}
                        hasActions
                        title={recordingTitle(item.fileName)}
                      />
                    </Button>
                    <div className="absolute end-1.5 top-1/2 -translate-y-1/2 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-[[data-popup-open]]:opacity-100">
                      <EntityActionsButton />
                    </div>
                  </EntityActions>
                </li>
              );
            })}
          </ul>
          {list.status === "loading" ? (
            <div aria-hidden="true" className="flex flex-col gap-0.5 px-3">
              {LOADING_ROWS.map((row) => (
                <div className="flex flex-col gap-1.5 px-2.5 py-2.5" key={row}>
                  <Skeleton className="h-3 w-3/4 rounded-full" />
                  <Skeleton className="h-2.5 w-1/2 rounded-full" />
                </div>
              ))}
            </div>
          ) : null}
          {list.status === "failed" ? (
            <div className="flex flex-col items-start gap-2 px-5.5 py-2">
              <p className="text-destructive text-xs text-pretty" role="alert">
                {t("history.loadFailed")}
              </p>
              <Button onClick={onRetry} size="xs" variant="outline">
                {t("retry")}
              </Button>
            </div>
          ) : null}
          {list.status === "ready" && items.length === 0 && session === null ? (
            <p className="text-muted-foreground px-5.5 py-2 text-xs text-pretty">
              {t("history.empty")}
            </p>
          ) : null}
        </ScrollArea>
      </nav>
      <DesktopSidebarFooter
        account={account}
        onOpenAccount={() => {
          invoke("transcribe_open_settings", { target: "general" }).catch(
            (error: unknown) => {
              reportDesktopError({
                code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
                operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
                ...rejectionReason(error),
                window: DESKTOP_TELEMETRY_WINDOWS.transcribe,
              });
            },
          );
        }}
      />
    </aside>
  );
};
