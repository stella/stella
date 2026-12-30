import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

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
import { useMountEffect } from "@stll/ui/effects";
import { FileInput } from "@stll/ui/file-input";
import { openFilePicker } from "@stll/ui/file-picker";
import { ScrollArea } from "@stll/ui/scroll-area";

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { usePermissionGrant } from "@/hooks/use-permission-grant";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useFormatter } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { INVOICE_PREFILL_PERMISSION } from "@/lib/organization/permissions/permission-grant";
import {
  allInvoicesQueryRoot,
  allTimeEntriesQueryRoot,
  contactsQueryRoot,
  tasksQueryRoot,
  workspaceContactsQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { downloadFile } from "@/lib/utils";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  workspacesKeys,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";

import {
  hasLinkedProgress,
  planLinkedRecords,
  runLinkedRecords,
} from "./linked-records";
import type { LinkedPlan } from "./linked-records";
import { writeLinkedRecord } from "./linked-writers";
import { matterImportCatalog } from "./matter-import-catalog";
import type { matterReport } from "./matter-source";
import type { MigrationPackage } from "./migration-package";

const save = (data: unknown, name: string) =>
  downloadFile(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    name,
    "non-word",
  );

const readJson = async (file: File): Promise<unknown> => {
  if (file.size > 10 * 1024 * 1024) {
    return null;
  }
  return JSON.parse(await file.text());
};

type LinkedImportProps = { handoff?: LinkedHandoff | undefined };

export const LinkedImport = ({ handoff }: LinkedImportProps) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const [open, setOpen] = useState(Boolean(handoff));
  const [current, setCurrent] = useState(handoff?.review);
  const [running, setRunning] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const blocker = useUnsavedWork({
    surface: "import-report",
    guard: "confirm-navigation",
    isDirty: running || unsaved,
  });

  return (
    <>
      <UnsavedWorkDialog blocker={blocker} risk="unfinished-work" />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!running) {
            if (!handoff && !next) {
              setUnsaved(false);
            }
            setOpen(next);
          }
        }}
      >
        <DialogTrigger render={<Button variant="outline" />}>
          {t("linked.title")}
        </DialogTrigger>
        <DialogPopup showCloseButton={!running}>
          <DialogHeader>
            <DialogTitle>{t("linked.title")}</DialogTitle>
            <DialogDescription>
              {handoff ? t("linked.packageReview") : t("linked.instructions")}
            </DialogDescription>
          </DialogHeader>
          {open && (
            <LinkedBody
              running={running}
              setRunning={setRunning}
              initial={current}
              sources={handoff?.sources}
              remember={setCurrent}
              unsaved={unsaved}
              setUnsaved={setUnsaved}
            />
          )}
          {!running && (
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>
                {common("close")}
              </DialogClose>
            </DialogFooter>
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
};

type Uploads = {
  report: File | null;
  manifest: File | null;
  receipt: File | null;
  files: File[];
};

type PackageSources = Pick<MigrationPackage, "records" | "files"> & {
  report: ReturnType<typeof matterReport>;
};
type Review =
  | { plan: LinkedPlan; problem: null }
  | { plan: null; problem: "invalid" | "destination" | "mismatch" | "lookup" };
export type LinkedHandoff = { sources: PackageSources; review: Review };

export const useLinkedReviewer = () => {
  const { id: userId, activeOrganizationId: organizationId } =
    useAuthenticatedUser();
  const client = useQueryClient();

  const common = useTranslations("common");
  return async (
    sources: Uploads | PackageSources,
    receipt: File | null,
  ): Promise<Review> => {
    const available = await Result.tryPromise(
      async () =>
        await client.query({
          ...workspacesRouteOptions(organizationId),
          staleTime: 0,
        }),
    );
    if (available.isErr()) {
      return { problem: "lookup", plan: null };
    }
    const checked = await Result.tryPromise(async () => {
      let manifest: unknown;
      let report: unknown;
      if ("records" in sources) {
        manifest = sources.records;
        report = sources.report;
      } else {
        manifest = sources.manifest ? await readJson(sources.manifest) : null;
        report = sources.report ? await readJson(sources.report) : null;
      }
      return await planLinkedRecords({
        manifest,
        report,
        receipt: receipt ? await readJson(receipt) : undefined,
        documentsLabel: common("documents"),
        files: sources.files,
        organizationId,
        userId,
        matters: available.value.workspaces,
      });
    });
    if (checked.isErr()) {
      return { problem: "invalid", plan: null };
    }
    if (checked.value.isErr()) {
      return { problem: checked.value.error, plan: null };
    }
    return { problem: null, plan: checked.value.value };
  };
};

const Sources = ({
  inputs,
  onChange,
  preview,
}: {
  inputs: Uploads;
  onChange: (next: Uploads) => void;
  preview: () => void;
}) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const format = useFormatter();
  const fields: (keyof Omit<Uploads, "files">)[] = [
    "report",
    "manifest",
    "receipt",
  ];
  return (
    <>
      {fields.map((field) => (
        <div key={field} className="flex flex-col gap-1">
          <span>{t(`linked.${field}`)}</span>
          <FileInput
            accept=".json"
            file={inputs[field]}
            chooseLabel={common("chooseFile")}
            emptyLabel={t(`linked.${field}`)}
            onFileChange={(file) => onChange({ ...inputs, [field]: file })}
          />
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={() =>
            openFilePicker({
              multiple: true,
              onPick: (files) => onChange({ ...inputs, files }),
            })
          }
        >
          {common("documents")} ({format.number(inputs.files.length)})
        </Button>
        <Button
          variant="ghost"
          onClick={() =>
            save(
              [
                {
                  id: "c1",
                  matterId: "2",
                  kind: "contact",
                  type: "organization",
                  displayName: "Example",
                },
                { id: "t1", matterId: "2", kind: "task", name: "Review" },
                {
                  id: "d1",
                  matterId: "2",
                  kind: "document",
                  fileName: "example.pdf",
                },
                {
                  id: "h1",
                  matterId: "2",
                  kind: "time",
                  dateWorked: "2026-01-05",
                  durationMinutes: 30,
                  timezoneId: "UTC",
                  narrative: "Review",
                  billable: false,
                },
                {
                  id: "i1",
                  matterId: "2",
                  kind: "invoice",
                  invoiceDate: "2026-01-06",
                  currency: "EUR",
                  line: {
                    description: "Review",
                    amountMinor: 10_000,
                    vatRateBps: 0,
                    vatTreatment: "not_vat_payer",
                  },
                },
              ],
              "linked-records-example.json",
            )
          }
        >
          {t("linked.example")}
        </Button>
      </div>
      <Button
        disabled={!inputs.report || !inputs.manifest}
        disabledReason={t("linked.instructions")}
        onClick={preview}
      >
        {common("preview")}
      </Button>
    </>
  );
};

type RunOptions = {
  plan: LinkedPlan | null | undefined;
  setRunning: (running: boolean) => void;
  updateReview: (next: Review) => void;
  setUnsaved: (unsaved: boolean) => void;
};
const useLinkedRun = ({
  plan,
  setRunning,
  updateReview,
  setUnsaved,
}: RunOptions) => {
  const client = useQueryClient();
  const access = usePermissionGrant(INVOICE_PREFILL_PERMISSION);
  const [failed, setFailed] = useState<number | null>(null);
  const active = useRef<AbortController | null>(null);
  useMountEffect(() => () => active.current?.abort());
  const start = async () => {
    if (!plan || active.current) {
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setRunning(true);
    setFailed(null);
    const completed = await runLinkedRecords(
      plan,
      async (record, key, checkpoint) => {
        controller.signal.throwIfAborted();
        const submit = resourceMutation({
          mutation: "importLinkedRecord",
          queryClient: client,
          mutationFn: async (item: typeof record) =>
            await writeLinkedRecord(
              item,
              key,
              checkpoint,
              access.type === "granted" ? access.grant : undefined,
            ),
        });
        return await submit(record);
      },
      controller.signal,
      (entries) => {
        updateReview({ plan: { ...plan, entries }, problem: null });
        setUnsaved(true);
      },
    );
    setFailed(completed.failed);
    active.current = null;
    setRunning(false);
    await refreshLinked(client, plan);
  };
  return { start, failed, stop: () => active.current?.abort() };
};

const LinkedBody = ({
  running,
  setRunning,
  sources,
  initial,
  remember,
  unsaved,
  setUnsaved,
}: {
  sources: PackageSources | undefined;
  initial: Review | undefined;
  unsaved: boolean;
  setUnsaved: (value: boolean) => void;
  remember: (review: Review) => void;
  running: boolean;
  setRunning: (next: boolean) => void;
}) => {
  const prepare = useLinkedReviewer();
  const common = useTranslations("common");
  const t = matterImportCatalog.useTranslations();
  const [inputs, setInputs] = useState<Uploads>({
    report: null,
    manifest: null,
    receipt: null,
    files: [],
  });
  const [review, setReview] = useState(initial);
  const plan = review?.plan;
  const problem = review?.problem;
  const updateReview = (next: Review) => {
    setReview(next);
    if (sources) {
      remember(next);
    }
  };
  const [reading, setReading] = useState(false);
  const preview = async (receipt: File | null) => {
    setReading(true);
    const checked = await prepare(sources ?? inputs, receipt);
    setReading(false);
    updateReview(checked);
  };

  const { start, failed, stop } = useLinkedRun({
    plan,
    setRunning,
    updateReview,
    setUnsaved,
  });
  return (
    <DialogPanel className="flex flex-col gap-3">
      <DialogFormState
        dirty={unsaved || (!plan && Boolean(inputs.receipt))}
        submitting={running}
      />
      {problem && (
        <p role="alert">
          {problem === "lookup" ? common("failed") : t(`linked.${problem}`)}
        </p>
      )}
      {reading && <p role="status">{common("loading")}</p>}
      {!reading && plan && (
        <Plan
          plan={plan}
          onSaved={() => setUnsaved(false)}
          running={running}
          failed={failed}
          start={() => {
            detached(start(), "linked-import.start");
          }}
          stop={stop}
        />
      )}
      {sources &&
        !running &&
        !reading &&
        failed === null &&
        !unsaved &&
        !hasLinkedProgress(plan) && (
          <FileInput
            accept=".json"
            file={inputs.receipt}
            chooseLabel={common("chooseFile")}
            emptyLabel={t("linked.receipt")}
            onFileChange={(receipt) => {
              setInputs({ ...inputs, receipt });
              detached(preview(receipt), "linked-import.preview");
            }}
          />
        )}
      {sources && !plan && !reading && (
        <Button
          onClick={() =>
            detached(preview(inputs.receipt), "linked-import.preview")
          }
        >
          {common("preview")}
        </Button>
      )}
      {!reading && !plan && !sources && (
        <Sources
          inputs={inputs}
          onChange={setInputs}
          preview={() => {
            detached(preview(inputs.receipt), "linked-import.preview");
          }}
        />
      )}
    </DialogPanel>
  );
};

const Plan = ({
  onSaved,
  plan,
  running,
  failed,
  start,
  stop,
}: {
  plan: LinkedPlan;
  onSaved: () => void;
  running: boolean;
  failed: number | null;
  start: () => void;
  stop: () => void;
}) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const matter = matterImportCatalog.useTranslations();
  const completed = plan.entries.filter((e) => e.createdId).length;
  const [offset, setOffset] = useState(0);
  const pageSize = 20;
  const rowStatus = (index: number) => {
    if (plan.entries[index]?.createdId) {
      return matter("matterImport.created");
    }
    return index === failed ? common("failed") : matter("matterImport.ready");
  };
  return (
    <>
      <p role="status">
        {matter("matterImport.progress", {
          completed,
          total: plan.steps.length,
        })}
      </p>
      {failed !== null && (
        <p role="alert">
          {t("linked.interrupted")} <bdi>{plan.steps[failed]?.source.id}</bdi>
        </p>
      )}
      <ScrollArea axis="vertical" className="max-h-64">
        <ul className="grid gap-2">
          {plan.steps
            .slice(offset, offset + pageSize)
            .map(({ source, destination, key }, index) => (
              <li className="text-sm wrap-anywhere" key={key}>
                <bdi>{destination}</bdi> · {t(`linked.${source.kind}`)} ·{" "}
                <bdi>{source.id}</bdi> · {rowStatus(offset + index)}
                <div className="text-muted-foreground">
                  <bdi>{JSON.stringify(source)}</bdi>
                </div>
              </li>
            ))}
        </ul>
      </ScrollArea>
      {plan.steps.length > pageSize && (
        <div className="flex items-center justify-between">
          {offset > 0 && (
            <Button
              variant="ghost"
              onClick={() => setOffset(offset - pageSize)}
            >
              {matter("matterImport.previous")}
            </Button>
          )}
          {matter("matterImport.page", {
            current: offset / pageSize + 1,
            total: Math.ceil(plan.steps.length / pageSize),
          })}
          {offset + pageSize < plan.steps.length && (
            <Button
              variant="ghost"
              onClick={() => setOffset(offset + pageSize)}
            >
              {matter("matterImport.next")}
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {running ? (
          <Button onClick={stop}>{common("cancel")}</Button>
        ) : (
          completed < plan.steps.length && (
            <Button onClick={start}>
              {matter("matterImport.start", {
                count: plan.steps.length - completed,
              })}
            </Button>
          )
        )}
        <Button
          variant="outline"
          onClick={() => {
            save(
              { fingerprint: plan.fingerprint, entries: plan.entries },
              "linked-results.json",
            );
            onSaved();
          }}
        >
          {common("download")} · {t("linked.receipt")}
        </Button>
      </div>
    </>
  );
};

const refreshLinked = async (
  client: ReturnType<typeof useQueryClient>,
  plan: LinkedPlan,
) => {
  const destinations = new Set(
    plan.steps.map((step) => step.record.workspaceId),
  );
  const roots: (readonly string[])[] = [
    workspacesKeys.all,
    contactsQueryRoot(),
    allInvoicesQueryRoot(),
    allTimeEntriesQueryRoot(),
  ];
  for (const workspaceId of destinations) {
    if (workspaceId) {
      roots.push(
        entitiesKeys.all(workspaceId),
        tasksQueryRoot(workspaceId),
        workspaceContactsQueryRoot(workspaceId),
      );
    }
  }
  await Promise.all(
    roots.map(async (queryKey) => await client.invalidateQueries({ queryKey })),
  );
};
