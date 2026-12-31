import { type RefObject, useId, useRef, useState } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { useLatestCallback, useMountEffect } from "@stll/ui/effects";
import { FileInput } from "@stll/ui/file-input";
import { Label } from "@stll/ui/label";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import { SecretInput } from "@/components/secret-input";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { readQueryResult } from "@/lib/errors/query-result";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { matterImportCatalog } from "./matter-import-catalog";
import {
  historySchema,
  type JobAction,
  type JobSummary,
  MIGRATION_PATH,
  type ReviewReason,
  UPLOAD_TOTAL_MS,
  WORKER_REFUSAL,
} from "./worker-contract";

const REQUEST_MS = 30_000;
const POLL_MS = 3000;
const availability = resourceQueryOptions(
  queryOptions({
    queryKey: ["migration-worker", "available"],
    queryFn: async ({ signal }) => {
      const checked = await Result.tryPromise(
        async () =>
          await fetchWithTimeout(MIGRATION_PATH, {
            method: "HEAD",
            credentials: "omit",
            redirect: "error",
            signal,
            timeout: { type: "total", ms: REQUEST_MS },
          }),
      );
      return (
        checked.isOk() &&
        checked.value.status === 204 &&
        checked.value.headers.get("X-Stella-Migrations") === "1"
      );
    },
    staleTime: 60_000,
  }),
  { type: "independent" },
);

export const MigrationCenter = ({
  organizationId,
}: {
  organizationId: string;
}) => {
  const available = useQuery(availability);
  return available.isSuccess && available.data ? (
    <CenterDialog organizationId={organizationId} />
  ) : null;
};
const CenterDialog = ({ organizationId }: { organizationId: string }) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button variant="outline" />}>
        {t("center.title")}
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("center.title")}</DialogTitle>
          <DialogDescription>
            {t("center.intro")} {t("center.worker")}
          </DialogDescription>
        </DialogHeader>
        {open && (
          <CenterBody key={organizationId} organizationId={organizationId} />
        )}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {common("close")}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type Connection = { organizationId: string; code: string };

/** What went wrong, named by the message that says what to do about it. */
type Failure =
  | "accessRefused"
  | "packageRefused"
  | "workerBusy"
  | "jobChanged"
  | "reviewAccount"
  | "workerUnavailable";

class WorkerRequestError extends TaggedError("WorkerRequestError")<{
  message: string;
  failure: Failure;
  cause?: unknown;
}> {}

const failureOf = (status: number, uploading: boolean): Failure => {
  switch (status) {
    case WORKER_REFUSAL.access:
      return "accessRefused";
    case WORKER_REFUSAL.conflict:
      return uploading ? "workerBusy" : "jobChanged";
    case WORKER_REFUSAL.tooLarge:
    case WORKER_REFUSAL.package:
      return "packageRefused";
    case WORKER_REFUSAL.account:
      return "reviewAccount";
    default:
      return "workerUnavailable";
  }
};

const requestHistory = async (
  { code, organizationId }: Connection,
  command: JobAction | File,
  signal?: AbortSignal,
): Promise<Result<JobSummary[], WorkerRequestError>> => {
  const file = command instanceof File;
  const answer = await Result.tryPromise(async () => {
    const response = await fetchWithTimeout(MIGRATION_PATH, {
      method: "POST",
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      timeout: { type: "total", ms: file ? UPLOAD_TOTAL_MS : REQUEST_MS },
      headers: {
        "Content-Type": file ? "application/zip" : "application/json",
        Authorization: `Bearer ${code}`,
        "X-Stella-Organization": organizationId,
      },
      body: file ? command : JSON.stringify(command),
    });
    return response.ok
      ? v.parse(historySchema, await response.json())
      : response.status;
  });
  if (answer.isErr()) {
    return Result.err(
      new WorkerRequestError({
        message: "The import worker did not answer",
        failure: "workerUnavailable",
        cause: answer.error,
      }),
    );
  }
  if (typeof answer.value === "number") {
    return Result.err(
      new WorkerRequestError({
        message: `The import worker answered ${String(answer.value)}`,
        failure: failureOf(answer.value, file),
      }),
    );
  }
  return Result.ok(answer.value);
};

const CenterBody = ({ organizationId }: { organizationId: string }) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const name = useId();
  const [code, setCode] = useState("");
  const [connected, setConnected] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const once = useSingleFlight();
  const connect = async () => {
    setFailure(null);
    const jobs = await requestHistory(
      { organizationId, code },
      { action: "history" },
    );
    setConnected(jobs.isOk());
    setFailure(jobs.isErr() ? jobs.error.failure : null);
  };
  if (connected) {
    return <History connection={{ organizationId, code }} />;
  }
  return (
    <DialogPanel className="flex flex-col gap-3">
      <DialogFormState dirty={false} submitting={once.pending} />
      <Label htmlFor={name}>{t("center.access")}</Label>
      <SecretInput
        id={name}
        autoComplete="off"
        disabled={once.pending}
        value={code}
        onChange={(event) => setCode(event.target.value.trim())}
      />
      {failure && <p role="alert">{t(`center.${failure}`)}</p>}
      <Button
        disabled={!code || once.pending}
        disabledReason={once.pending ? common("loading") : t("center.access")}
        onClick={() => detached(once.run(connect), "migration.connect")}
      >
        {t("center.connect")}
      </Button>
    </DialogPanel>
  );
};

// A paused job stays active until its step in flight is recorded.
const isActive = (job: JobSummary) =>
  (job.state === "paused" && job.pending !== null) ||
  job.state === "queued" ||
  job.state === "running" ||
  job.rollback === "queued" ||
  job.rollback === "running";

const previewPackage = async (file: File) => {
  const { readMigrationPackage } = await import("./migration-package");
  return await readMigrationPackage(file);
};

type Preview = { file: File; matters: number; records: number };
const historyReader =
  (connection: Connection) =>
  async ({ signal }: { signal: AbortSignal }) =>
    // A failed read keeps the last jobs on screen and the poll running.
    readQueryResult(
      await requestHistory(connection, { action: "history" }, signal),
    );
/** A ref for a button that passes its focus to `heir` when it goes away. */
const useFocusHandover = (heir: RefObject<HTMLElement | null>) =>
  useLatestCallback((node: HTMLButtonElement | null) => () => {
    if (node !== null && document.activeElement === node) {
      heir.current?.focus();
    }
  });

const History = ({ connection }: { connection: Connection }) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const visit = useId();
  const history = useQuery(
    resourceQueryOptions(
      queryOptions({
        queryKey: [
          "migration-worker",
          "jobs",
          connection.organizationId,
          visit,
        ],
        queryFn: historyReader(connection),
        gcTime: 0,
        // Asked without a connection too, so its failure is said at once.
        networkMode: "always",
        refetchInterval: ({ state }) =>
          state.data?.some(isActive) ? POLL_MS : false,
      }),
      { type: "independent" },
    ),
  );
  const once = useSingleFlight();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const refresh = useRef<HTMLButtonElement | null>(null);
  const queueButton = useFocusHandover(refresh);
  // The button that opened the history is gone.
  useMountEffect(() => refresh.current?.focus());
  const readFailure = WorkerRequestError.is(history.error)
    ? history.error.failure
    : "workerUnavailable";
  const shownFailure = failure ?? (history.isError ? readFailure : null);
  const select = async (file: File | null) => {
    setPreview(null);
    setFailure(null);
    if (!file) {
      return;
    }
    const result = await previewPackage(file);
    if (result.isErr()) {
      setFailure("packageRefused");
      return;
    }
    setPreview({
      file,
      matters: result.value.matters.length,
      records: result.value.records.length,
    });
  };
  const submit = (command: JobAction | File) => {
    detached(
      once.run(async () => {
        setFailure(null);
        const result = await requestHistory(connection, command);
        if (result.isErr()) {
          setFailure(result.error.failure);
          if (result.error.failure === "jobChanged") {
            await history.refetch();
          }
          return;
        }
        if (command instanceof File) {
          setPreview(null);
        }
        await history.refetch();
      }),
      "migration.submit",
    );
  };
  return (
    <DialogPanel className="flex flex-col gap-3">
      <DialogFormState dirty={Boolean(preview)} submitting={once.pending} />
      <FileInput
        accept=".zip"
        chooseLabel={common("chooseFile")}
        emptyLabel={t("center.preview")}
        file={preview?.file ?? null}
        disabled={once.pending}
        disabledReason={common("loading")}
        onFileChange={(file) =>
          detached(
            once.run(async () => await select(file)),
            "migration.preview",
          )
        }
      />
      {preview && (
        <>
          <p>
            {t("center.summary", {
              matters: preview.matters,
              records: preview.records,
            })}
          </p>
          <Button
            ref={queueButton}
            disabled={once.pending}
            disabledReason={common("loading")}
            onClick={containedEventHandler(() => submit(preview.file))}
          >
            {t("center.submit")}
          </Button>
        </>
      )}
      <Button
        ref={refresh}
        variant="outline"
        onClick={containedEventHandler(() =>
          detached(history.refetch(), "migration.refresh"),
        )}
      >
        {t("center.refresh")}
      </Button>
      {shownFailure && <p role="alert">{t(`center.${shownFailure}`)}</p>}
      {history.isPending && <p role="status">{common("loading")}</p>}
      {history.data?.length === 0 && <p>{t("center.empty")}</p>}
      {history.data?.map((job) => (
        <Job key={job.id} job={job} submit={submit} busy={once.pending} />
      ))}
    </DialogPanel>
  );
};

const REVIEW_TEXT = {
  matters: "reviewMatters",
  client: "reviewClient",
  account: "reviewAccount",
  service: "reviewService",
  uncertain: "uncertain",
  expired: "reviewExpired",
} as const satisfies Record<ReviewReason, string>;

type JobStep =
  | { type: "pause" }
  | { type: "resume"; waiting: boolean }
  | { type: "retry"; position: number }
  | { type: "archive"; waiting: boolean };

/** The one thing a person can do with a job now. */
const nextStep = (job: JobSummary): JobStep | null => {
  switch (job.state) {
    case "queued":
    case "running":
      return { type: "pause" };
    case "paused":
      // The step in flight is recorded before the job can go on.
      return { type: "resume", waiting: job.pending !== null };
    case "review":
      if (job.pending === null) {
        return { type: "resume", waiting: false };
      }
      return job.reason === "expired"
        ? null
        : { type: "retry", position: job.pending };
    case "complete":
      return job.created > job.archived
        ? {
            type: "archive",
            waiting: job.rollback === "queued" || job.rollback === "running",
          }
        : null;
    default:
      job.state satisfies never;
      return panic("Unknown import state");
  }
};

type ConfirmationProps = {
  explanation: string | null;
  labelledBy: string;
  /** Takes the focus when the job moves on under an open confirmation. */
  heir: RefObject<HTMLElement | null>;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};
const Confirmation = ({
  explanation,
  labelledBy,
  heir,
  busy,
  onConfirm,
  onCancel,
}: ConfirmationProps) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const text = useId();
  const group = useRef<HTMLDivElement | null>(null);
  const handOver = useFocusHandover(heir);
  // Cancel is the first button in the group.
  useMountEffect(() => group.current?.querySelector("button")?.focus());
  return (
    <div
      ref={group}
      role="group"
      aria-labelledby={labelledBy}
      aria-describedby={explanation === null ? undefined : text}
      className="flex flex-col gap-2"
    >
      {explanation !== null && <p id={text}>{explanation}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          ref={handOver}
          variant="outline"
          onClick={containedEventHandler(onCancel)}
        >
          {common("cancel")}
        </Button>
        <Button
          ref={handOver}
          disabled={busy}
          disabledReason={common("loading")}
          onClick={containedEventHandler(onConfirm)}
        >
          {t("center.confirm")}
        </Button>
      </div>
    </div>
  );
};

type JobProps = {
  job: JobSummary;
  busy: boolean;
  submit: (command: JobAction) => void;
};
const Job = ({ job, busy, submit }: JobProps) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const format = useFormatter();
  const { id, state, rollback, reason } = job;
  const step = nextStep(job);
  const stepKey = JSON.stringify(step);
  const [confirming, setConfirming] = useState<string | null>(null);
  const title = useId();
  const trigger = useId();
  const card = useRef<HTMLElement | null>(null);
  // One button carries every step, so focus survives a state change. When no
  // step is left, focus stays with the job.
  const holdFocus = useFocusHandover(card);
  const settle = () => {
    // The step button is the first one in the card.
    card.current?.querySelector("button")?.focus();
    setConfirming(null);
  };
  const run = () => {
    if (!step) {
      return;
    }
    submit(
      step.type === "retry"
        ? { action: "retry", id, position: step.position }
        : { action: step.type, id },
    );
  };
  const waiting = step !== null && "waiting" in step && step.waiting;
  const retryWarning = reason === "uncertain" ? null : t("center.uncertain");
  const explanation =
    step?.type === "archive" ? t("center.warning") : retryWarning;
  const asks = step?.type === "retry" || step?.type === "archive";
  return (
    <section
      ref={card}
      tabIndex={-1}
      aria-labelledby={title}
      className="flex flex-col gap-2 rounded-md border p-3"
    >
      <p id={title}>
        <bdi>{id.slice(0, 12)}</bdi>{" "}
        {job.submitted !== null &&
          format.dateTime(
            new Date(job.submitted),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          )}
      </p>
      <div role="status">
        <p>
          {t(`center.${rollback ?? state}`)} ·{" "}
          {format.number(rollback ? job.archived : job.completed)} /{" "}
          {format.number(rollback ? job.created : job.total)}
        </p>
        {reason && <p>{t(`center.${REVIEW_TEXT[reason]}`)}</p>}
        {rollback === "review" && <p>{t("center.archiveIncomplete")}</p>}
      </div>
      {step && (
        <Button
          ref={holdFocus}
          id={trigger}
          className="self-start"
          variant={
            step.type === "pause" || step.type === "archive"
              ? "outline"
              : "default"
          }
          disabled={busy || waiting}
          disabledReason={common("loading")}
          aria-expanded={asks ? confirming === stepKey : undefined}
          onClick={containedEventHandler(() => {
            if (asks) {
              setConfirming(stepKey);
            } else {
              run();
            }
          })}
        >
          {step.type === "retry"
            ? t("center.retry", { step: step.position + 1 })
            : t(`center.${step.type}`)}
        </Button>
      )}
      {step && asks && confirming === stepKey && (
        <Confirmation
          explanation={explanation}
          labelledBy={trigger}
          heir={card}
          busy={busy}
          onCancel={settle}
          onConfirm={() => {
            settle();
            run();
          }}
        />
      )}
    </section>
  );
};
