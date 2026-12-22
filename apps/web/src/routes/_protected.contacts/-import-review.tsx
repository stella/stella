import { useRef, useState } from "react";

import { getRouteApi, Link } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  CONTACT_IMPORT_ISSUE_CODE,
  CONTACT_TYPES,
  type ContactImportField,
  type ContactImportIssueCode,
  type ContactImportTaxIdScheme,
  type ContactType,
} from "@stll/api-contract";
import { stableStringify } from "@stll/stable-stringify";
import { Button } from "@stll/ui/button";
import { useDebouncedCallback } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import {
  AlertTriangleIcon,
  CheckIcon,
  PlusIcon,
  Undo2Icon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";
import {
  clearContactImportRequest,
  resolveContactImportRequest,
} from "@/routes/_protected.contacts/-contact-import-request";
import {
  customFieldId,
  readCandidateField,
  readCustomFields,
  toWireCandidate,
  withCandidateType,
  withCustomFields,
  writeCandidateField,
} from "@/routes/_protected.contacts/-import-candidate";
import type {
  ImportCandidate,
  ImportCommitPayload,
  ImportEditableField,
  ImportEditableTextField,
  ImportIssue,
  ImportSkipReason,
  ImportWarning,
} from "@/routes/_protected.contacts/-import-candidate";

const VALIDATION_DEBOUNCE_MS = 400;

const protectedRouteApi = getRouteApi("/_protected");

/** One label per import field, shared by the mapping select and the cards. */
export const IMPORT_FIELD_LABELS = {
  type: "contacts.importStudio.fields.type",
  display_name: "common.displayName",
  prefix: "contacts.importStudio.fields.prefix",
  first_name: "contacts.importStudio.fields.first_name",
  middle_name: "contacts.importStudio.fields.middle_name",
  last_name: "contacts.importStudio.fields.last_name",
  suffix: "contacts.importStudio.fields.suffix",
  date_of_birth: "common.anonymizationLabels.dateOfBirth",
  nationality_codes: "contacts.fields.nationalities",
  organization_name: "common.organizationName",
  primary_email: "contacts.importStudio.fields.primary_email",
  primary_phone: "contacts.importStudio.fields.primary_phone",
  address_line_1: "contacts.importStudio.fields.address_line_1",
  address_line_2: "contacts.importStudio.fields.address_line_2",
  city: "contacts.importStudio.fields.city",
  state: "contacts.importStudio.fields.state",
  postal_code: "contacts.importStudio.fields.postal_code",
  country: "common.country",
  notes: "common.notes",
  tags: "templates.tags",
  registration_number: "contacts.fields.registrationNumber",
  tax_id: "common.taxId",
} as const satisfies Record<ContactImportField, TranslationKey>;

const IMPORT_ISSUE_LABELS = {
  [CONTACT_IMPORT_ISSUE_CODE.ADDRESS_LINE_REQUIRED]:
    "contacts.importStudio.issue.address_line_required",
  [CONTACT_IMPORT_ISSUE_CODE.DISPLAY_NAME_REQUIRED]:
    "contacts.importStudio.issue.display_name_required",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_EMAIL]:
    "contacts.importStudio.issue.invalid_email",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_DATE_OF_BIRTH]:
    "contacts.invalidDateOfBirth",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_NATIONALITY_CODES]:
    "contacts.invalidNationalityCodes",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_PHONE]:
    "contacts.importStudio.issue.invalid_phone",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_TAGS]:
    "contacts.importStudio.issue.invalid_tags",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_TAX_ID]:
    "contacts.importStudio.issue.invalid_tax_id",
  [CONTACT_IMPORT_ISSUE_CODE.INVALID_TYPE]:
    "contacts.importStudio.issue.invalid_type",
  [CONTACT_IMPORT_ISSUE_CODE.IN_FILE_DUPLICATE]:
    "contacts.importStudio.issue.in_file_duplicate",
  [CONTACT_IMPORT_ISSUE_CODE.ROW_LENGTH_MISMATCH]:
    "contacts.importStudio.issue.row_length_mismatch",
  [CONTACT_IMPORT_ISSUE_CODE.TAX_ID_REQUIRED]:
    "contacts.importStudio.issue.tax_id_required",
  [CONTACT_IMPORT_ISSUE_CODE.TOO_LONG]: "contacts.importStudio.issue.too_long",
  [CONTACT_IMPORT_ISSUE_CODE.TOO_MANY_CUSTOM_FIELDS]:
    "contacts.importStudio.issue.too_many_custom_fields",
  [CONTACT_IMPORT_ISSUE_CODE.TOO_MANY_TAGS]:
    "contacts.importStudio.issue.too_many_tags",
} as const satisfies Record<ContactImportIssueCode, TranslationKey>;

const IMPORT_SKIP_REASON_LABELS = {
  duplicate_contact_id: "contacts.import.skippedDuplicateContactId",
  duplicate_external_ref: "contacts.import.skippedDuplicateExternalRef",
  duplicate_tax_id: "contacts.import.skippedDuplicateTaxId",
  in_file_duplicate: "contacts.import.skippedInFileDuplicate",
  invalid_row: "contacts.import.skippedInvalidRow",
  invalid_tax_id: "contacts.import.skippedInvalidTaxId",
  contacts_limit_reached: "contacts.import.skippedLimitReached",
} as const satisfies Record<ImportSkipReason, TranslationKey>;

/** Which text fields get a multi-line input. Total, so a new one must decide. */
const IS_MULTILINE_IMPORT_FIELD = {
  address_line_1: false,
  display_name: false,
  first_name: false,
  last_name: false,
  notes: true,
  organization_name: false,
  primary_email: false,
  primary_phone: false,
  registration_number: false,
  tax_id: false,
} as const satisfies Record<ImportEditableTextField, boolean>;

type ImportReviewSeedRow = {
  candidate: ImportCandidate;
  issues: ImportIssue[];
  /** Position in the source, kept stable while rows are edited or removed. */
  rowNumber: number;
  warnings: ImportWarning[];
};

type ImportReviewRow = ImportReviewSeedRow & {
  /** Local identity for editing the reviewed row. */
  id: SafeId<"contact">;
};

export type ImportReviewResult = { rowNumber: number; displayName: string } & (
  | {
      status: "created" | "updated" | "unchanged";
      contactId: SafeId<"contact">;
    }
  | { status: "skipped"; reason: ImportSkipReason }
);

/**
 * Whether the issue list on screen reflects the rows on screen. The server is
 * the only validator, so a rejected validation leaves nothing committable
 * rather than a stale "ready" verdict.
 */
type ImportReviewValidation =
  | { status: "settled" }
  | { status: "pending" }
  | { status: "failed"; message: string };

type UseImportReviewOptions = {
  /** Runs after a successful commit, before the receipt is shown. */
  onImported?: (() => Promise<void>) | undefined;
};

type SeedValidatedArgs = {
  candidates: ImportCandidate[];
  taxIdScheme: ContactImportTaxIdScheme;
};

type SeedArgs = {
  rows: ImportReviewSeedRow[];
  taxIdScheme: ContactImportTaxIdScheme;
};

type ValidatedImportRows = NonNullable<
  Awaited<ReturnType<typeof api.contacts.import.validate.post>>["data"]
>["rows"];

export const toImportReviewSeedRows = (
  rows: ValidatedImportRows,
): ImportReviewSeedRow[] =>
  rows.map(({ contact, issues, rowNumber, warnings }) => ({
    candidate: contact,
    issues,
    rowNumber,
    warnings,
  }));

export type ImportReview = {
  rows: ImportReviewRow[];
  isDirty: boolean;
  results: ImportReviewResult[] | null;
  validation: ImportReviewValidation;
  validCount: number;
  errorCount: number;
  isImporting: boolean;
  isSeeding: boolean;
  canImport: boolean;
  seed: (args: SeedArgs) => void;
  seedValidated: (args: SeedValidatedArgs) => Promise<boolean>;
  updateRow: (id: SafeId<"contact">, candidate: ImportCandidate) => void;
  removeRow: (id: SafeId<"contact">) => void;
  commit: () => Promise<void>;
  reset: () => void;
};

/**
 * Editable review over reviewed contacts: it holds the rows, asks the server
 * to re-check them after every edit, and commits the ones with no issues under
 * a retry identity keyed on the rows themselves.
 */
export const useImportReview = ({
  onImported,
}: UseImportReviewOptions = {}): ImportReview => {
  const submit = useIdempotentSubmit();
  const t = useTranslations();
  const scope = protectedRouteApi.useRouteContext({
    select: ({ user }) => ({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  });

  const [rows, setRows] = useState<ImportReviewRow[]>([]);
  const [initialCandidates, setInitialCandidates] = useState("[]");
  const [taxIdScheme, setTaxIdScheme] =
    useState<ContactImportTaxIdScheme>("none");
  const [results, setResults] = useState<ImportReviewResult[] | null>(null);
  const [validation, setValidation] = useState<ImportReviewValidation>({
    status: "settled",
  });
  const [isImporting, setIsImporting] = useState(false);
  const [isSeeding, setIsSeeding] = useState(false);
  // Edits outpace the network: only the newest validation may write issues
  // back, otherwise a slow answer would repaint issues for rows that moved.
  const validationGeneration = useRef(0);

  const requestValidation = async (
    candidates: ImportCandidate[],
    rowNumbers: number[],
    scheme: ContactImportTaxIdScheme,
  ) =>
    await Result.tryPromise(async () => {
      const response = await api.contacts.import.validate.post({
        taxIdScheme: scheme,
        rows: candidates.map(toWireCandidate),
        rowNumbers,
      });
      return unwrapApiResponse(response);
    });

  const revalidate = async () => {
    const generation = validationGeneration.current;
    const pending = rows;
    setValidation({ status: "pending" });
    const result = await requestValidation(
      pending.map(({ candidate }) => candidate),
      pending.map(({ rowNumber }) => rowNumber),
      taxIdScheme,
    );
    if (generation !== validationGeneration.current) {
      return;
    }
    if (Result.isError(result)) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "useImportReview.revalidate:failure",
        scope: {
          type: "handler",
          handlerId: "useImportReview.revalidate:failure",
        },
      });
      setValidation({
        status: "failed",
        message: userErrorFromThrown(
          result.error,
          t("contacts.importStudio.validateFailed"),
        ),
      });
      return;
    }
    setValidation({ status: "settled" });
    setRows((previous) =>
      previous.map((row, index) => {
        const validated = result.value.rows.at(index);
        return validated ? { ...row, issues: validated.issues } : row;
      }),
    );
  };

  const scheduleValidation = useDebouncedCallback(() => {
    detached(revalidate(), "contact-import-review.validate");
  }, VALIDATION_DEBOUNCE_MS);

  const seed = ({ rows: seedRows, taxIdScheme: scheme }: SeedArgs) => {
    validationGeneration.current += 1;
    scheduleValidation.cancel();
    setTaxIdScheme(scheme);
    setInitialCandidates(
      stableStringify(
        seedRows.map(({ candidate, rowNumber }) => ({ candidate, rowNumber })),
      ),
    );
    setResults(null);
    setValidation({ status: "settled" });
    setRows(
      seedRows.map((row) => ({
        ...row,
        id: toSafeId<"contact">(createUuid()),
      })),
    );
  };

  const seedValidated = async ({
    candidates,
    taxIdScheme: scheme,
  }: SeedValidatedArgs) => {
    setIsSeeding(true);
    const result = await requestValidation(
      candidates,
      candidates.map((_, index) => index + 1),
      scheme,
    );
    setIsSeeding(false);
    if (Result.isError(result)) {
      getAnalytics().captureError(result.error, {
        fingerprintKey: "useImportReview.seedValidated:failure",
        scope: {
          type: "handler",
          handlerId: "useImportReview.seedValidated:failure",
        },
      });
      notifyUserError(result.error, t("contacts.importStudio.validateFailed"));
      return false;
    }
    seed({
      taxIdScheme: scheme,
      rows: toImportReviewSeedRows(result.value.rows),
    });
    return true;
  };

  const updateRow = (id: SafeId<"contact">, candidate: ImportCandidate) => {
    validationGeneration.current += 1;
    // An unchecked edit is not committable, so the verdict goes stale the
    // moment the reviewer types, not when the debounced request starts.
    setValidation({ status: "pending" });
    setRows((previous) =>
      previous.map((row) => (row.id === id ? { ...row, candidate } : row)),
    );
    scheduleValidation();
  };

  const removeRow = (id: SafeId<"contact">) => {
    validationGeneration.current += 1;
    scheduleValidation.cancel();
    setValidation({ status: "settled" });
    setRows((previous) => previous.filter((row) => row.id !== id));
  };

  const reset = () => {
    submit.reset();
    validationGeneration.current += 1;
    scheduleValidation.cancel();
    setRows([]);
    setInitialCandidates("[]");
    setResults(null);
    setValidation({ status: "settled" });
  };

  const validRows = rows.filter(({ issues }) => issues.length === 0);
  const errorCount = rows.length - validRows.length;
  const canImport =
    validRows.length > 0 && validation.status === "settled" && !isImporting;

  const commit = async () => {
    if (!canImport) {
      return;
    }
    setIsImporting(true);
    const payload = {
      taxIdScheme,
      rows: validRows.map(({ candidate }) => toWireCandidate(candidate)),
    } satisfies ImportCommitPayload;

    const outcome = await Result.tryPromise(async () => {
      const request = await resolveContactImportRequest({ payload, scope });
      const response = await submit.run({
        operation: "contact-import",
        send: async (body) => api.contacts.import.put(body),
        body: {
          importRequestId: request.id,
          ...payload,
        },
      });
      return { data: unwrapApiResponse(response), request };
    });
    setIsImporting(false);

    if (Result.isError(outcome)) {
      getAnalytics().captureError(outcome.error, {
        fingerprintKey: "useImportReview.commit:failure",
        scope: { type: "handler", handlerId: "useImportReview.commit:failure" },
      });
      notifyUserError(outcome.error, t("contacts.importStudio.importFailed"));
      return;
    }

    clearContactImportRequest({ storageKey: outcome.value.request.storageKey });
    setResults(
      outcome.value.data.results.map((result) => {
        const row = validRows.at(result.index);
        const rowNumber = row?.rowNumber ?? result.index;
        const displayName = row?.candidate.displayName ?? "";
        return result.status === "skipped"
          ? {
              rowNumber,
              displayName,
              status: "skipped",
              reason: result.reason,
            }
          : {
              rowNumber,
              displayName,
              status: result.status,
              contactId: result.contactId,
            };
      }),
    );
    setRows([]);
    await onImported?.();
  };

  return {
    rows,
    isDirty:
      results === null &&
      stableStringify(
        rows.map(({ candidate, rowNumber }) => ({ candidate, rowNumber })),
      ) !== initialCandidates,
    results,
    validation,
    validCount: validRows.length,
    errorCount,
    isImporting,
    isSeeding,
    canImport,
    seed,
    seedValidated,
    updateRow,
    removeRow,
    commit,
    reset,
  };
};

type ImportCandidateCardProps = {
  row: ImportReviewRow;
  /** Which inputs the card offers, in the order they are shown. */
  fields: readonly ImportEditableField[];
  onChange: (candidate: ImportCandidate) => void;
  onRemove: () => void;
};

/** One reviewed contact, editable, with the issues the server reported on it. */
export const ImportCandidateCard = ({
  row,
  fields,
  onChange,
  onRemove,
}: ImportCandidateCardProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const customFields = readCustomFields(row.candidate);

  const setCustomField = (
    index: number,
    patch: { label?: string; value?: string },
  ) => {
    onChange(
      withCustomFields(
        row.candidate,
        customFields.map((field, fieldIndex) => {
          if (fieldIndex !== index) {
            return field;
          }
          const label = patch.label ?? field.label;
          return {
            id: customFieldId(label, fieldIndex),
            label,
            value: patch.value ?? field.value,
          };
        }),
      ),
    );
  };

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border p-3"
      id={`import-row-${String(row.rowNumber)}`}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          {row.issues.length === 0 ? (
            <CheckIcon className="text-success size-4" />
          ) : (
            <AlertTriangleIcon className="text-destructive size-4" />
          )}
          <span>
            {row.candidate.displayName.trim() ||
              t("contacts.import.rowLabel", {
                index: format.number(row.rowNumber),
              })}
          </span>
          {row.candidate.displayName.trim() && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {t("contacts.importStudio.sourceRow", {
                  index: format.number(row.rowNumber),
                })}
              </span>
            </>
          )}
        </h3>
        <Button
          aria-label={t("common.remove")}
          onClick={onRemove}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {fields.map((field) =>
          field === "type" ? (
            <Field key={field}>
              <FieldLabel>{t(IMPORT_FIELD_LABELS.type)}</FieldLabel>
              <Select
                onValueChange={(value) => {
                  if (isContactType(value)) {
                    onChange(withCandidateType(row.candidate, value));
                  }
                }}
                value={row.candidate.type}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {CONTACT_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {t(`contacts.type.${type}`)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </Field>
          ) : (
            <Field
              className={cn(
                IS_MULTILINE_IMPORT_FIELD[field] && "sm:col-span-2",
              )}
              key={field}
            >
              <FieldLabel>{t(IMPORT_FIELD_LABELS[field])}</FieldLabel>
              {IS_MULTILINE_IMPORT_FIELD[field] ? (
                <Textarea
                  onChange={(event) =>
                    onChange(
                      writeCandidateField(
                        row.candidate,
                        field,
                        event.target.value,
                      ),
                    )
                  }
                  rows={3}
                  value={readCandidateField(row.candidate, field)}
                />
              ) : (
                <Input
                  onChange={(event) =>
                    onChange(
                      writeCandidateField(
                        row.candidate,
                        field,
                        event.target.value,
                      ),
                    )
                  }
                  value={readCandidateField(row.candidate, field)}
                />
              )}
            </Field>
          ),
        )}
      </div>

      {row.warnings.map((warning) => (
        <p
          className="text-warning-foreground flex items-center gap-1.5 text-sm"
          key={`${warning.code}:${warning.column ?? warning.duplicateOfRowNumber ?? "row"}`}
        >
          <AlertTriangleIcon className="size-4" />
          {warning.code === "ignored_populated_column" ? (
            t("contacts.importStudio.warning.ignored_populated_column", {
              column: warning.column ?? "",
            })
          ) : (
            <a
              className="underline"
              href={`#import-row-${String(warning.duplicateOfRowNumber)}`}
            >
              {t("contacts.importStudio.warning.possible_in_file_duplicate", {
                row: format.number(warning.duplicateOfRowNumber ?? 0),
              })}
            </a>
          )}
        </p>
      ))}

      <fieldset className="flex flex-col gap-2">
        <legend className="text-muted-foreground text-xs font-medium">
          {t("contacts.customFields.title")}
        </legend>
        {customFields.map((field, index) => (
          <div
            className="flex items-end gap-2"
            key={`custom-field-${String(index)}`}
          >
            <Field className="min-w-0 flex-1">
              <FieldLabel className="sr-only">
                {t("contacts.customFields.label")}
              </FieldLabel>
              <Input
                aria-label={t("contacts.customFields.label")}
                onChange={(event) =>
                  setCustomField(index, { label: event.target.value })
                }
                placeholder={t("contacts.customFields.labelPlaceholder")}
                value={field.label}
              />
            </Field>
            <Field className="min-w-0 flex-1">
              <FieldLabel className="sr-only">
                {t("contacts.customFields.value")}
              </FieldLabel>
              <Input
                aria-label={t("contacts.customFields.value")}
                onChange={(event) =>
                  setCustomField(index, { value: event.target.value })
                }
                placeholder={t("common.value")}
                value={field.value}
              />
            </Field>
            <Button
              aria-label={t("contacts.customFields.removeField")}
              onClick={() =>
                onChange(
                  withCustomFields(
                    row.candidate,
                    customFields.filter(
                      (_, fieldIndex) => fieldIndex !== index,
                    ),
                  ),
                )
              }
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </div>
        ))}
        <Button
          className="self-start"
          onClick={() =>
            onChange(
              withCustomFields(row.candidate, [
                ...customFields,
                {
                  id: customFieldId("", customFields.length),
                  label: "",
                  value: "",
                },
              ]),
            )
          }
          size="sm"
          type="button"
          variant="ghost"
        >
          <PlusIcon />
          {t("contacts.customFields.addField")}
        </Button>
      </fieldset>

      {row.issues.length > 0 && (
        <ul className="text-destructive space-y-1 text-xs">
          {row.issues.map((issue) => (
            <li
              className="flex items-start gap-1.5"
              key={`${issue.code}-${issue.field ?? "row"}`}
            >
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {t(IMPORT_ISSUE_LABELS[issue.code])}
                {issue.field && (
                  <span className="text-muted-foreground ms-1">
                    ({t(IMPORT_FIELD_LABELS[issue.field])})
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

/** The receipt a commit returns: one line per submitted row. */
export const ImportResultsList = ({
  results,
  undoneContactIds,
}: {
  results: ImportReviewResult[];
  /** Created contacts a later undo removed; they no longer have a page. */
  undoneContactIds?: ReadonlySet<string> | undefined;
}) => (
  <ul className="flex flex-col gap-1.5 text-sm">
    {results.map((result) => (
      <li className="flex items-center gap-1.5" key={result.rowNumber}>
        <ImportResultLine result={result} undoneContactIds={undoneContactIds} />
      </li>
    ))}
  </ul>
);

// Each line names the contact; a written one links to its page so the
// receipt is a way into the imported data, not just a tally.
const ImportResultLine = ({
  result,
  undoneContactIds,
}: {
  result: ImportReviewResult;
  undoneContactIds: ReadonlySet<string> | undefined;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const name =
    result.displayName ||
    t("contacts.import.rowLabel", { index: format.number(result.rowNumber) });

  if (result.status === "skipped") {
    return (
      <>
        <AlertTriangleIcon className="text-destructive size-4 shrink-0" />
        <span>{name}</span>
        <span className="text-muted-foreground">
          {t(IMPORT_SKIP_REASON_LABELS[result.reason])}
        </span>
      </>
    );
  }
  if (undoneContactIds?.has(result.contactId)) {
    return (
      <>
        <Undo2Icon className="text-muted-foreground size-4 shrink-0" />
        <span className="text-muted-foreground">{name}</span>
        <span className="text-muted-foreground">
          {t("contacts.importStudio.undoneRow")}
        </span>
      </>
    );
  }
  return (
    <>
      <CheckIcon className="text-success size-4 shrink-0" />
      <Link
        className="hover:underline"
        params={{ contactId: result.contactId }}
        to="/contacts/$contactId"
      >
        {name}
      </Link>
    </>
  );
};

const isContactType = (value: unknown): value is ContactType =>
  CONTACT_TYPES.some((type) => type === value);
