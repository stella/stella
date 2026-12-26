import { useState } from "react";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/browser";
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

import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { contactsKeys, contactsOptions } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { downloadFile } from "@/lib/utils";
import { workspacesRouteOptions } from "@/lib/workspaces/queries";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  type LinkedHandoff,
  LinkedImport,
  useLinkedReviewer,
} from "./linked-import";
import { matterImportCatalog } from "./matter-import-catalog";
import {
  hasColumnConflict,
  linkedDestinationsReady,
  MATTER_FIELDS,
  type MatterMapping,
  type MatterPreview,
  type MatterResult,
  previewMatters,
  UNMAPPED,
} from "./matter-import.logic";
import {
  loadProfile,
  MATTER_SOURCE_ACCEPT,
  matterReport,
  readMappingFile,
  readMatterSource,
  restoreMatterReport,
} from "./matter-source";
import type { MigrationPackage } from "./migration-package";
import { useMatterBatch } from "./use-matter-batch";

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

type Spreadsheet = Parameters<typeof previewMatters>[0] & {
  headers: string[];
  linked?: Pick<MigrationPackage, "records" | "files">;
  sourceIds: string[];
  inputFingerprint: string;
  workspaceIds: Set<string>;
};

const reviewSheet = (sheet: Spreadsheet) => {
  const preview = previewMatters(sheet);
  const ready = preview.filter((row) => row.status === "ready").length;
  const blocked = Boolean(
    sheet.linked && !linkedDestinationsReady(preview, sheet.linked.records),
  );
  return { sheet, preview, ready, skipped: preview.length - ready, blocked };
};

const ImportDialog = ({
  organizationId,
  onOpenChange,
}: Pick<MatterImportProps, "onOpenChange"> & { organizationId: string }) => {
  const t = matterImportCatalog.useTranslations();
  const common = useTranslations("common");

  const review = useImportReview(organizationId);
  const { sheet, ready, reading, error, blocked } = review;
  const { handoff, reviewLinked } = usePackageHandoff(sheet, organizationId);
  const batch = useMatterBatch(review.preview, reviewLinked);
  const { running, results, start } = batch;
  const resumeLinked =
    sheet?.linked && ready === 0 && Boolean(sheet.imported?.size);
  const [saved, setSaved] = useState(false);
  const blocker = useUnsavedWork({
    surface: "import-report",
    guard: "confirm-navigation",
    isDirty: running || (!saved && results !== null),
  });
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
        <UnsavedWorkDialog blocker={blocker} risk="unfinished-work" />
        <DialogHeader>
          <DialogTitle>{t("matterImport.trigger")}</DialogTitle>
          {!results && (
            <DialogDescription>
              {t("matterImport.instructions")}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <ImportInputs review={review} running={running} results={results} />
          <ReviewRows review={review} batch={batch} />
          {blocked && !results && (
            <p role="alert">{t("linked.packageBlocked")}</p>
          )}
          {results && sheet?.linked && !handoff && (
            <p role="alert">{t("linked.destination")}</p>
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
                  if (!sheet) {
                    return;
                  }
                  const report = matterReport(results, {
                    organizationId,
                    inputFingerprint: sheet.inputFingerprint,
                    mapping: sheet.mapping,
                  });
                  downloadFile(
                    new Blob([JSON.stringify(report)], {
                      type: "application/json",
                    }),
                    "matter-import-results.json",
                  );
                  setSaved(true);
                }}
              >
                {common("download")} <bdi>JSON</bdi>
              </Button>
            )}
            {results && handoff && <LinkedImport handoff={handoff} />}
            {!results && !reading && !error && !blocked && resumeLinked && (
              <Button onClick={start}>{t("linked.title")}</Button>
            )}
            {!results && !reading && !error && !blocked && ready > 0 && (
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

const usePackageHandoff = (
  sheet: Spreadsheet | undefined,
  organizationId: string,
) => {
  const prepare = useLinkedReviewer();
  const [handoff, setHandoff] = useState<LinkedHandoff | null>(null);
  const reviewLinked = async (results: MatterResult[]) => {
    if (
      !sheet?.linked ||
      !linkedDestinationsReady(results, sheet.linked.records)
    ) {
      return;
    }
    const sources = {
      ...sheet.linked,
      report: matterReport(results, {
        organizationId,
        inputFingerprint: sheet.inputFingerprint,
        mapping: sheet.mapping,
      }),
    };
    const review = await prepare(sources, null);
    setHandoff({ sources, review });
  };
  return { handoff, reviewLinked };
};

const loadImportContext = async (
  organizationId: string,
  selected: File,
  queryClient: QueryClient,
) => {
  const contactList = contactsOptions(organizationId);
  const lookup = await Result.tryPromise(
    async () =>
      await Promise.all([
        queryClient.query({
          ...workspacesRouteOptions(organizationId),
          staleTime: 0,
        }),
        queryClient.query({
          ...workspacesRouteOptions(organizationId, WORKSPACE_STATUS.archived),
          staleTime: 0,
        }),
        // Check every contact page before treating a display name as unique.
        queryClient.infiniteQuery(
          resourceQueryOptions(
            {
              ...contactList,
              queryKey: [
                ...contactsKeys.lists(organizationId),
                "matter-import",
              ],
              gcTime: 0,
              staleTime: 0,
              pages: Number.MAX_SAFE_INTEGER,
            },
            {
              resources: [RESOURCE_TYPE.CONTACT],
              scope: { type: "organization", organizationId },
            },
          ),
        ),
        sha256Hex(selected),
      ]),
  );
  if (Result.isError(lookup)) {
    return null;
  }
  const [active, archived, contacts, inputFingerprint] = lookup.value;
  const finalPage = contacts.pages.at(-1);
  if (!finalPage || finalPage.nextCursor !== null) {
    return null;
  }
  const existing = [...active.workspaces, ...archived.workspaces];
  const capacity = active.creationCapacity.canCreate
    ? Math.max(0, active.creationCapacity.limit - existing.length)
    : 0;
  return {
    contacts: contacts.pages.flatMap(({ items }) =>
      items.map(({ id, displayName }) => ({ id, displayName })),
    ),
    existing,
    capacity,
    inputFingerprint,
    workspaceIds: new Set(existing.map((matter) => matter.id)),
  };
};

const useImportReview = (organizationId: string) => {
  const queryClient = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [review, setReview] = useState<ReturnType<typeof reviewSheet> | null>(
    null,
  );
  const [error, setError] = useState<
    "fileError" | "lookupError" | "profileError" | null
  >(null);
  const [reading, setReading] = useState(false);
  const [page, setPage] = useState(0);
  const [profile, setProfile] = useState<File | null>(null);
  const readFile = async (selected: File) => {
    setFile(selected);
    setProfile(null);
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
    const context = await loadImportContext(
      organizationId,
      selected,
      queryClient,
    );
    setReading(false);
    if (!context) {
      setError("lookupError");
      return;
    }
    setReview(reviewSheet({ ...parsed.value, ...context }));
  };

  const {
    sheet,
    preview = [],
    ready = 0,
    skipped = 0,
    blocked = false,
  } = review ?? {};
  const restore = async (selected: File) => {
    if (!sheet) {
      return;
    }
    setProfile(selected);
    setError(null);
    setReading(true);
    const parsed = await readMappingFile(selected);
    setReading(false);
    if (parsed.isErr()) {
      setError("profileError");
      return;
    }
    const input = parsed.value;
    const restored = Array.isArray(input)
      ? restoreMatterReport({
          input,
          sourceIds: sheet.sourceIds,
          headers: sheet.headers,
          organizationId,
          inputFingerprint: sheet.inputFingerprint,
          workspaceIds: sheet.workspaceIds,
        })
      : null;
    const mapping = restored?.mapping ?? loadProfile(input, sheet.headers);
    if (!mapping) {
      setError("profileError");
      return;
    }
    setReview(
      reviewSheet({
        ...sheet,
        mapping,
        ...(restored && { imported: restored.imported, held: restored.held }),
      }),
    );
    setPage(0);
  };

  const changeMapping = (mapping: MatterMapping) => {
    if (!sheet) {
      return;
    }
    setError(null);
    setProfile(null);
    setReview(reviewSheet({ ...sheet, mapping }));
    setPage(0);
  };
  return {
    sheet,
    preview,
    blocked,
    ready,
    skipped,
    profile,
    reading,
    error,
    file,
    readFile,
    restore,
    changeMapping,
    page,
    setPage,
  };
};

type ReviewState = ReturnType<typeof useImportReview>;

const ImportInputs = ({
  review,
  running,
  results,
}: {
  review: ReviewState;
  running: boolean;
  results: MatterResult[] | null;
}) => {
  const t = matterImportCatalog.useTranslations();
  const {
    file,
    readFile,
    reading,
    error,
    sheet,
    profile,
    restore,
    changeMapping,
  } = review;
  return (
    <>
      {!file && <LinkedImport />}
      {sheet?.linked && !results && (
        <p role="status">
          {t("linked.packageReady", { count: sheet.linked.records.length })}
        </p>
      )}
      {!results && (
        <FileInput
          accept={MATTER_SOURCE_ACCEPT}
          chooseLabel={t("matterImport.choose")}
          disabled={reading || running}
          emptyLabel={t("matterImport.formats")}
          file={file}
          onFileChange={(selected) => {
            detached(readFile(selected), "matter-import.read-file");
          }}
        />
      )}
      {reading && <p role="status">{t("matterImport.reading")}</p>}
      {error && (
        <p className="text-destructive" role="alert">
          {t(`matterImport.${error}`)}
        </p>
      )}
      {sheet && !results && !running && (
        <div className="flex flex-wrap gap-2">
          <FileInput
            accept=".json"
            file={profile}
            chooseLabel={t("matterImport.restore")}
            emptyLabel={t("matterImport.profile")}
            disabled={reading || Boolean(sheet.imported)}
            onFileChange={(selected) => {
              detached(restore(selected), "matter-import.restore");
            }}
          />
          {sheet.mapping.name !== UNMAPPED &&
            !hasColumnConflict(sheet.mapping) && (
              <Button
                variant="outline"
                onClick={() =>
                  downloadFile(
                    new Blob(
                      [
                        JSON.stringify({
                          version: 1,
                          headers: sheet.headers,
                          mapping: sheet.mapping,
                        }),
                      ],
                      { type: "application/json" },
                    ),
                    "matter-mapping.json",
                  )
                }
              >
                {t("matterImport.save")}
              </Button>
            )}
        </div>
      )}
      {sheet && !results && (
        <ColumnMapping
          sheet={sheet}
          disabled={reading || running || Boolean(sheet.imported)}
          onChange={(mapping) => {
            changeMapping(mapping);
          }}
        />
      )}
    </>
  );
};

type BatchState = ReturnType<typeof useMatterBatch>;

const ReviewRows = ({
  review,
  batch,
}: {
  review: ReviewState;
  batch: BatchState;
}) => {
  const t = matterImportCatalog.useTranslations();
  const { ready, preview, skipped, page, setPage } = review;
  const { results, interrupted, progress, running, cancel } = batch;
  const [resultPage, setResultPage] = useState(0);
  return (
    <>
      {interrupted && <p role="alert">{t("matterImport.stopped")}</p>}
      {results && (
        <p role="status">
          {t("matterImport.result", {
            created: results.filter((row) => row.status === "created").length,
            failed: results.filter(
              (row) => row.status === "failed" || row.status === "unconfirmed",
            ).length,
            skipped: results.filter(
              (row) =>
                row.status !== "failed" &&
                row.status !== "created" &&
                row.status !== "unconfirmed",
            ).length,
          })}
        </p>
      )}
      {progress !== null && (
        <div className="flex items-center justify-between">
          <p role="status">
            {t("matterImport.progress", {
              completed: progress,
              total: ready,
            })}
          </p>
          <Button variant="outline" onClick={cancel}>
            {t("matterImport.cancel")}
          </Button>
        </div>
      )}
      {preview.length > 0 && !running && (
        <>
          {!results && (
            <p role="status">{t("matterImport.summary", { ready, skipped })}</p>
          )}
          <Rows
            rows={results ?? preview}
            page={results ? resultPage : page}
            onPageChange={results ? setResultPage : setPage}
          />
        </>
      )}
    </>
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
