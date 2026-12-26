import { useRef, useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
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
} from "@stll/ui/dialog";
import { useMountEffect } from "@stll/ui/effects";
import { FileInput } from "@stll/ui/file-input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { contactsOptions } from "@/lib/contacts/queries";
import { downloadFile } from "@/lib/utils";
import { useCreateWorkspace } from "@/lib/workspaces/mutations";
import {
  workspacesKeys,
  workspacesRouteOptions,
} from "@/lib/workspaces/queries";

import { matterImportCatalog } from "./matter-import-catalog";
import {
  hasColumnConflict,
  MATTER_FIELDS,
  type MatterMapping,
  type MatterPreview,
  type MatterResult,
  previewMatters,
  runMatterImport,
  UNMAPPED,
} from "./matter-import.logic";
import { MATTER_SOURCE_ACCEPT, readMatterSource } from "./matter-source";

type MatterImportProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export const MatterImport = ({ open, onOpenChange }: MatterImportProps) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  if (!open) {
    return null;
  }
  return (
    <ImportDialog
      key={activeOrganizationId}
      organizationId={activeOrganizationId}
      onOpenChange={onOpenChange}
    />
  );
};

type Spreadsheet = Parameters<typeof previewMatters>[0] & { headers: string[] };

const reviewSheet = (sheet: Spreadsheet) => {
  const preview = previewMatters(sheet);
  const ready = preview.filter((row) => row.status === "ready").length;
  return { sheet, preview, ready, skipped: preview.length - ready };
};

const ImportDialog = ({
  organizationId,
  onOpenChange,
}: Pick<MatterImportProps, "onOpenChange"> & { organizationId: string }) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");
  const queryClient = useQueryClient();
  const create = useCreateWorkspace({ refresh: "manual" });
  const [file, setFile] = useState<File | null>(null);
  const [review, setReview] = useState<ReturnType<typeof reviewSheet> | null>(
    null,
  );
  const [error, setError] = useState<"fileError" | "lookupError" | null>(null);
  const [reading, setReading] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<MatterResult[] | null>(null);
  const [page, setPage] = useState(0);
  const batch = useRef<AbortController | null>(null);
  useMountEffect(() => () => batch.current?.abort());

  const readFile = async (selected: File) => {
    setFile(selected);
    setReview(null);
    setPage(0);
    setError(null);
    setReading(true);
    const parsed = await readMatterSource(selected);
    if (
      Result.isError(parsed) ||
      !parsed.value.headers.length ||
      !parsed.value.rows.some((row) => row.some((cell) => cell.trim()))
    ) {
      setError("fileError");
      setReading(false);
      return;
    }
    const lookup = await Result.tryPromise(
      async () =>
        await Promise.all([
          queryClient.fetchQuery({
            ...workspacesRouteOptions(organizationId),
            staleTime: 0,
          }),
          queryClient.fetchQuery({
            ...workspacesRouteOptions(
              organizationId,
              WORKSPACE_STATUS.archived,
            ),
            staleTime: 0,
          }),
          // Check every contact page before treating a display name as unique.
          queryClient.fetchInfiniteQuery({
            ...contactsOptions(organizationId),
            staleTime: 0,
            pages: Number.MAX_SAFE_INTEGER,
          }),
        ]),
    );
    setReading(false);
    if (Result.isError(lookup)) {
      setError("lookupError");
      return;
    }
    const [active, archived, contacts] = lookup.value;
    setReview(
      reviewSheet({
        ...parsed.value,
        contacts: contacts.pages.flatMap(({ items }) =>
          items.map(({ id, displayName }) => ({ id, displayName })),
        ),
        existing: [...active.workspaces, ...archived.workspaces],
      }),
    );
  };

  const { sheet, preview = [], ready = 0, skipped = 0 } = review ?? {};
  const start = async () => {
    if (batch.current) {
      return;
    }
    const controller = new AbortController();
    batch.current = controller;
    setProgress(0);
    const completed = await runMatterImport({
      preview,
      signal: controller.signal,
      create: create.mutateAsync,
      onProgress: setProgress,
    });
    await queryClient.invalidateQueries({ queryKey: workspacesKeys.all });
    setResults(completed);
    setPage(0);
    setProgress(null);
  };
  const running = progress !== null;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!running) {
          onOpenChange(open);
        }
      }}
    >
      <DialogPopup className="max-w-3xl" showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>{t("matterImport.trigger")}</DialogTitle>
          {!results && (
            <DialogDescription>
              {t("matterImport.instructions")}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          {!results && (
            <FileInput
              accept={MATTER_SOURCE_ACCEPT}
              chooseLabel={t("matterImport.choose")}
              disabled={reading || running}
              emptyLabel={t("matterImport.formats")}
              file={file}
              onFileChange={readFile}
            />
          )}
          {reading && <p role="status">{t("matterImport.reading")}</p>}
          {error && (
            <p className="text-destructive" role="alert">
              {t(`matterImport.${error}`)}
            </p>
          )}
          {sheet && !results && (
            <ColumnMapping
              sheet={sheet}
              disabled={running}
              onChange={(mapping) => {
                setReview(reviewSheet({ ...sheet, mapping }));
                setPage(0);
              }}
            />
          )}
          {results && (
            <p role="status">
              {t("matterImport.result", {
                created: results.filter((row) => row.status === "created")
                  .length,
                failed: results.filter((row) => row.status === "failed").length,
                skipped,
              })}
            </p>
          )}
          {progress !== null && (
            <p role="status">
              {t("matterImport.progress", {
                completed: progress,
                total: ready,
              })}
            </p>
          )}
          {preview.length > 0 && !running && (
            <>
              {!results && (
                <p role="status">
                  {t("matterImport.summary", { ready, skipped })}
                </p>
              )}
              <Rows
                rows={results ?? preview}
                page={page}
                onPageChange={setPage}
              />
            </>
          )}
        </DialogPanel>
        {!running && (
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {results ? t("matterImport.done") : t("matterImport.cancel")}
            </DialogClose>
            {results && (
              <Button
                variant="outline"
                onClick={() => {
                  const report = results.map((row) => ({
                    sourceId: row.sourceId,
                    row: row.row,
                    status: row.status,
                    ...(row.status === "created"
                      ? { workspaceId: row.workspaceId }
                      : {}),
                  }));
                  downloadFile(
                    new Blob([JSON.stringify(report, null, 2)], {
                      type: "application/json",
                    }),
                    "matter-import-results.json",
                  );
                }}
              >
                {common("download")} <bdi>JSON</bdi>
              </Button>
            )}
            {!results && ready > 0 && (
              <Button onClick={start}>
                {t("matterImport.start", { count: ready })}
              </Button>
            )}
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
};

type ColumnMappingProps = {
  sheet: Spreadsheet;
  disabled: boolean;
  onChange: (mapping: MatterMapping) => void;
};

const ColumnMapping = ({
  sheet: { headers, mapping },
  disabled,
  onChange,
}: ColumnMappingProps) => {
  const t = matterImportCatalog.useTranslations();
  const columns = headers.map((header, index) => ({
    label:
      t("matterImport.column", { number: index + 1 }) +
      (header ? " · " + header : ""),
    value: index,
  }));
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {MATTER_FIELDS.map(({ field, required }) => {
          const label = t(`matterImport.${field}`);
          const items = [
            {
              value: UNMAPPED,
              label: required
                ? t("matterImport.chooseName")
                : t("matterImport.ignore"),
            },
            ...columns,
          ];
          return (
            <div className="grid min-w-0 gap-1 text-sm" key={field}>
              {label}
              <Select
                disabled={disabled}
                items={items}
                value={mapping[field]}
                onValueChange={(value) => {
                  if (value !== null) {
                    onChange({ ...mapping, [field]: value });
                  }
                }}
              >
                <SelectTrigger aria-label={label}>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          );
        })}
      </div>
      {hasColumnConflict(mapping) && (
        <p className="text-destructive" role="alert">
          {t("matterImport.columnGuidance")}
        </p>
      )}
      <p className="text-muted-foreground text-sm">
        {t("matterImport.visibility")}
      </p>
    </>
  );
};

const PAGE_SIZE = 10;

type RowsProps = {
  rows: (MatterPreview | MatterResult)[];
  page: number;
  onPageChange: (page: number) => void;
};

const Rows = ({ rows, page, onPageChange }: RowsProps) => {
  const t = matterImportCatalog.useTranslations();
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{t("matterImport.row")}</TableHead>
            {MATTER_FIELDS.map(({ field }) => (
              <TableHead key={field}>{t(`matterImport.${field}`)}</TableHead>
            ))}
            <TableHead>{t("matterImport.status")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((row) => (
            <TableRow key={row.row}>
              <TableCell numeric>{row.row}</TableCell>
              {MATTER_FIELDS.map(({ field }) => (
                <TableCell className="max-w-44" key={field} truncate>
                  <bdi>{row[field]}</bdi>
                </TableCell>
              ))}
              <TableCell>{t(`matterImport.${row.status}`)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-3 text-sm">
          <Button
            size="sm"
            variant="outline"
            disabled={page === 0}
            disabledReason={t("matterImport.page", {
              current: page + 1,
              total: pages,
            })}
            onClick={() => onPageChange(page - 1)}
          >
            {t("matterImport.previous")}
          </Button>
          {t("matterImport.page", { current: page + 1, total: pages })}
          <Button
            size="sm"
            variant="outline"
            disabled={page + 1 === pages}
            disabledReason={t("matterImport.page", {
              current: page + 1,
              total: pages,
            })}
            onClick={() => onPageChange(page + 1)}
          >
            {t("matterImport.next")}
          </Button>
        </div>
      )}
    </>
  );
};
