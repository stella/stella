import { useState } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Loader } from "@stll/ui/loader";

import { useFormatter } from "@/i18n/formatting-context";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { downloadApiFile } from "@/lib/files/download-api-file";
import { logExportStart, runLogExport } from "@/lib/files/log-export";
import type {
  LogExportProgress,
  LogExportSource,
} from "@/lib/files/log-export";

type LogExportRequest = {
  source: LogExportSource;
  controller: AbortController;
};

type LogExportState =
  | { type: "closed" }
  | ({ type: "counting" | "countFailed" } & LogExportRequest)
  | ({ type: "ready"; counted: LogExportCount } & LogExportRequest)
  | ({
      type: "running" | "failed" | "done";
      total: number;
      progress: LogExportProgress;
    } & LogExportRequest);

type UseLogExportOptions = {
  title: string;
  failure: string;
  /** Names the export in error reports. */
  handlerId: string;
};

/**
 * Counts the rows of an export first, then saves its files one after the other.
 * While it is open no second export starts, and closing it asks for no more.
 */
export const useLogExport = ({
  title,
  failure,
  handlerId,
}: UseLogExportOptions) => {
  const [state, setState] = useState<LogExportState>({ type: "closed" });

  const report = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "LogExportDialog:failure",
      scope: { type: "handler", handlerId },
    });
    notifyUserError(error, failure);
  };

  const count = async (source: LogExportSource) => {
    const controller = new AbortController();
    const request = { source, controller };
    setState({ type: "counting", ...request });
    const counted = await Result.tryPromise({
      try: async () => await source.countRows(controller.signal),
      catch: (error) => error,
    });
    if (controller.signal.aborted) {
      return;
    }
    if (Result.isError(counted)) {
      setState({ type: "countFailed", ...request });
      report(counted.error);
      return;
    }
    setState({ type: "ready", counted: counted.value, ...request });
  };

  const download = async (
    { source, controller }: LogExportRequest,
    total: number,
    from: LogExportProgress,
  ) => {
    const request = { source, controller };
    let progress = from;
    setState({ type: "running", total, progress, ...request });
    const run = await Result.tryPromise({
      try: async () =>
        await runLogExport({
          exportPart: source.exportPart,
          from,
          signal: controller.signal,
          onPart: ({ downloadUrl }, delivered) => {
            progress = delivered;
            downloadApiFile(downloadUrl);
            setState({ type: "running", total, progress, ...request });
          },
        }),
      catch: (error) => error,
    });
    if (controller.signal.aborted) {
      return;
    }
    if (Result.isError(run)) {
      setState({ type: "failed", total, progress, ...request });
      report(run.error);
      return;
    }
    setState({ type: "done", total, progress, ...request });
  };

  const open = (source: LogExportSource) =>
    detached(count(source), "log-export.count");

  const close = () => {
    if (state.type !== "closed") {
      state.controller.abort();
    }
    setState({ type: "closed" });
  };

  return {
    isOpen: state.type !== "closed",
    open,
    dialog:
      state.type === "closed" ? null : (
        <LogExportDialog
          failure={failure}
          onClose={close}
          onDownload={(total, from) =>
            detached(download(state, total, from), "log-export.download")
          }
          onRecount={() => open(state.source)}
          state={state}
          title={title}
        />
      ),
  };
};

type OpenLogExportState = Exclude<LogExportState, { type: "closed" }>;

type LogExportDialogProps = {
  title: string;
  failure: string;
  state: OpenLogExportState;
  onClose: () => void;
  onRecount: () => void;
  onDownload: (total: number, from: LogExportProgress) => void;
};

const LogExportDialog = ({
  title,
  failure,
  state,
  onClose,
  onRecount,
  onDownload,
}: LogExportDialogProps) => {
  const t = useTranslations();
  return (
    <Dialog
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) {
          onClose();
        }
      }}
    >
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div aria-live="polite" className="text-sm">
            <LogExportStatus failure={failure} state={state} />
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button onClick={onClose} variant="outline">
            {state.type === "done" ? t("common.close") : t("common.cancel")}
          </Button>
          <LogExportAction
            onDownload={onDownload}
            onRecount={onRecount}
            state={state}
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

const LogExportStatus = ({
  failure,
  state,
}: Pick<LogExportDialogProps, "failure" | "state">) => {
  const t = useTranslations();
  const format = useFormatter();
  switch (state.type) {
    case "counting":
      return <Loader label={t("common.loading")} size="sm" />;
    case "countFailed":
      return failure;
    case "ready":
      return t("billing.invoices.totalEntries", {
        count: state.counted.rowCount,
      });
    case "done":
      return t("billing.invoices.totalEntries", {
        count: state.progress.rowCount,
      });
    case "running":
    case "failed": {
      const progress = t("common.stepProgress", {
        current: format.number(state.progress.rowCount),
        total: format.number(state.total),
      });
      return state.type === "failed" ? (
        `${failure} ${progress}`
      ) : (
        <span className="flex items-center gap-2">
          <Loader size="sm" variant="decorative" />
          {progress}
        </span>
      );
    }
    default:
      state satisfies never;
      return panic("Unknown log export state");
  }
};

const LogExportAction = ({
  state,
  onRecount,
  onDownload,
}: Pick<LogExportDialogProps, "state" | "onRecount" | "onDownload">) => {
  const t = useTranslations();
  switch (state.type) {
    case "countFailed":
      return <Button onClick={onRecount}>{t("common.tryAgain")}</Button>;
    case "failed":
      return (
        <Button onClick={() => onDownload(state.total, state.progress)}>
          {t("common.tryAgain")}
        </Button>
      );
    case "counting":
    case "ready":
    case "running":
      return (
        <Button
          disabled={state.type !== "ready" || state.counted.rowCount === 0}
          disabledReason={
            state.type === "ready"
              ? t("settings.organization.auditLogsEmpty")
              : t(
                  state.type === "running"
                    ? "settings.organization.auditLogsExporting"
                    : "common.loading",
                )
          }
          loading={state.type === "running"}
          onClick={() => {
            if (state.type === "ready") {
              onDownload(state.counted.rowCount, logExportStart(state.counted));
            }
          }}
        >
          {t("common.download")}
        </Button>
      );
    case "done":
      return null;
    default:
      state satisfies never;
      return panic("Unknown log export state");
  }
};
