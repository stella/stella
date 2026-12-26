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

import { planLinkedRecords, runLinkedRecords } from "./linked-records";
import type { LinkedPlan } from "./linked-records";
import { writeLinkedRecord } from "./linked-writers";
import { matterImportCatalog } from "./matter-import-catalog";

const save = (data: unknown, name: string) =>
  downloadFile(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    name,
  );

const readJson = async (file: File): Promise<unknown> => {
  if (file.size > 10 * 1024 * 1024) {
    return null;
  }
  return JSON.parse(await file.text());
};

export const LinkedImport = () => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!running) {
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
          <DialogDescription>{t("linked.instructions")}</DialogDescription>
        </DialogHeader>
        {open && <LinkedBody running={running} setRunning={setRunning} />}
        {!running && (
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {common("close")}
            </DialogClose>
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
};

type Uploads = {
  report: File | null;
  manifest: File | null;
  receipt: File | null;
  files: File[];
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

const LinkedBody = ({
  running,
  setRunning,
}: {
  running: boolean;
  setRunning: (next: boolean) => void;
}) => {
  const { id: userId, activeOrganizationId: organizationId } =
    useAuthenticatedUser();
  const client = useQueryClient();
  const access = usePermissionGrant(INVOICE_PREFILL_PERMISSION);
  const common = useTranslations("common");
  const t = matterImportCatalog.useTranslations();
  const [inputs, setInputs] = useState<Uploads>({
    report: null,
    manifest: null,
    receipt: null,
    files: [],
  });
  const [plan, setPlan] = useState<LinkedPlan | null>(null);
  const [problem, setProblem] = useState<
    "invalid" | "destination" | "mismatch" | null
  >(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [reading, setReading] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const blocker = useUnsavedWork({
    surface: "import-report",
    guard: "confirm-navigation",
    isDirty: running || unsaved,
  });
  const active = useRef<AbortController | null>(null);
  useMountEffect(() => () => active.current?.abort());

  const preview = async () => {
    if (!inputs.manifest || !inputs.report) {
      return;
    }
    setReading(true);
    setProblem(null);
    const { manifest, report, receipt, files } = inputs;
    const parsed = await Result.tryPromise(async () => {
      const available = await client.query({
        ...workspacesRouteOptions(organizationId),
        staleTime: 0,
      });
      return await planLinkedRecords({
        manifest: await readJson(manifest),
        report: await readJson(report),
        receipt: receipt ? await readJson(receipt) : undefined,
        documentsLabel: common("documents"),
        files,
        organizationId,
        userId,
        matters: available.workspaces,
      });
    });
    setReading(false);
    if (parsed.isErr()) {
      setProblem("invalid");
      return;
    }
    if (parsed.value.isErr()) {
      setProblem(parsed.value.error);
      return;
    }
    setPlan(parsed.value.value);
  };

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
        setPlan({ ...plan, entries });
        setUnsaved(true);
      },
    );
    setFailed(completed.failed);
    active.current = null;
    setRunning(false);
    await refreshLinked(client, plan);
  };
  return (
    <DialogPanel className="flex flex-col gap-3">
      <UnsavedWorkDialog blocker={blocker} risk="unfinished-work" />
      {problem && <p role="alert">{t(`linked.${problem}`)}</p>}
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
          stop={() => active.current?.abort()}
        />
      )}
      {!reading && !plan && (
        <Sources
          inputs={inputs}
          onChange={setInputs}
          preview={() => {
            detached(preview(), "linked-import.preview");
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
