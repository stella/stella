import { useId, useState } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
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
import { FileInput } from "@stll/ui/file-input";
import { Label } from "@stll/ui/label";

import { SecretInput } from "@/components/secret-input";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { ClientOperationError } from "@/lib/errors/client";
import { readQueryResult } from "@/lib/errors/query-result";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { matterImportCatalog } from "./matter-import-catalog";
import {
  historySchema,
  type JobAction,
  type JobSummary,
  MIGRATION_PATH,
} from "./worker-contract";

const REQUEST_MS = 30_000;
const UPLOAD_MS = 15 * 60 * 1000;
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
const requestHistory = async (
  { code, organizationId }: Connection,
  command: JobAction | File,
  signal?: AbortSignal,
): Promise<Result<JobSummary[], ClientOperationError>> => {
  const file = command instanceof File;
  const answer = await Result.tryPromise(async () => {
    const response = await fetchWithTimeout(MIGRATION_PATH, {
      method: "POST",
      signal,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      timeout: { type: "total", ms: file ? UPLOAD_MS : REQUEST_MS },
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
  if (answer.isErr() || typeof answer.value === "number") {
    return Result.err(
      new ClientOperationError({
        action: "migration-worker",
        message: "The import worker did not return its jobs",
        cause: answer.isErr() ? answer.error : answer.value,
      }),
    );
  }
  return Result.ok(answer.value);
};

const CenterBody = ({ organizationId }: { organizationId: string }) => {
  const t = matterImportCatalog.useTranslations();
  const name = useId();
  const [code, setCode] = useState("");
  const [connected, setConnected] = useState(false);
  const [failed, setFailed] = useState(false);
  const once = useSingleFlight();
  const connect = async () => {
    setFailed(false);
    const jobs = await requestHistory(
      { organizationId, code },
      { action: "history" },
    );
    setConnected(jobs.isOk());
    setFailed(jobs.isErr());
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
      {failed && <p role="alert">{t("center.failure")}</p>}
      <Button
        disabled={!code || once.pending}
        disabledReason={t("center.access")}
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
        refetchInterval: ({ state }) =>
          state.data?.some(isActive) ? POLL_MS : false,
      }),
      { type: "independent" },
    ),
  );
  const once = useSingleFlight();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const select = async (file: File | null) => {
    setPreview(null);
    setFailed(false);
    if (!file) {
      return;
    }
    const result = await previewPackage(file);
    if (result.isErr()) {
      setFailed(true);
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
        setFailed(false);
        const result = await requestHistory(connection, command);
        if (result.isErr()) {
          setFailed(true);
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
            disabled={once.pending}
            disabledReason={common("loading")}
            onClick={() => submit(preview.file)}
          >
            {t("center.submit")}
          </Button>
        </>
      )}
      <Button
        variant="outline"
        onClick={() => detached(history.refetch(), "migration.refresh")}
      >
        {t("center.refresh")}
      </Button>
      {(failed || history.isError) && <p role="alert">{t("center.failure")}</p>}
      {history.isPending && <p role="status">{common("loading")}</p>}
      {history.data?.length === 0 && <p>{t("center.empty")}</p>}
      {history.data?.map((job) => (
        <Job
          key={JSON.stringify([
            job.id,
            job.state,
            job.pending,
            job.rollback,
            job.archived,
          ])}
          job={job}
          submit={submit}
          busy={once.pending}
        />
      ))}
    </DialogPanel>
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
  const [confirm, setConfirm] = useState<"archive" | "retry" | null>(null);
  const { id, state, rollback, pending } = job;
  const canResume = state === "paused" || state === "review";
  const canArchive =
    state === "complete" &&
    job.created > job.archived &&
    (!rollback || rollback === "review");
  const retry = state === "review" && pending !== null;
  return (
    <div className="flex flex-col gap-2 rounded-md border p-3">
      <p>
        <bdi>{id.slice(0, 12)}</bdi>{" "}
        {job.submitted !== null &&
          format.dateTime(
            new Date(job.submitted),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          )}
      </p>
      <p role="status">
        {t(`center.${rollback ?? state}`)} ·{" "}
        {format.number(rollback ? job.archived : job.completed)} /{" "}
        {format.number(rollback ? job.created : job.total)}
      </p>
      {!busy && (
        <>
          {(state === "running" || state === "queued") && (
            <Button
              className="self-start"
              variant="outline"
              onClick={() => submit({ action: "pause", id })}
            >
              {t("center.pause")}
            </Button>
          )}
          {canResume && pending === null && (
            <Button
              className="self-start"
              onClick={() => submit({ action: "resume", id })}
            >
              {t("center.resume")}
            </Button>
          )}
          {retry && !confirm && (
            <Button className="self-start" onClick={() => setConfirm("retry")}>
              {t("center.retry")} {format.number(pending + 1)}
            </Button>
          )}
          {canArchive && !confirm && (
            <Button
              className="self-start"
              variant="outline"
              onClick={() => setConfirm("archive")}
            >
              {t("center.archive")}
            </Button>
          )}
          {((confirm === "archive" && canArchive) ||
            (confirm === "retry" && retry)) && (
            <>
              <p>
                {confirm === "archive"
                  ? t("center.warning")
                  : t("center.uncertain")}
              </p>
              <Button
                className="self-start"
                onClick={() => {
                  if (confirm === "archive") {
                    submit({ action: "archive", id });
                  } else if (pending !== null) {
                    submit({ action: "retry", id, position: pending });
                  }
                  setConfirm(null);
                }}
              >
                {t("center.confirm")}
              </Button>
              <Button
                className="self-start"
                variant="outline"
                onClick={() => setConfirm(null)}
              >
                {common("cancel")}
              </Button>
            </>
          )}
        </>
      )}
    </div>
  );
};
