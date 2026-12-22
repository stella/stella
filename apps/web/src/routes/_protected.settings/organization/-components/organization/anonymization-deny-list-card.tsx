import { useState } from "react";
import { useFormStatus } from "react-dom";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { DEFAULT_CHAT_ANON_ENTITY_LABELS } from "@stll/anonymize-chat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import { Trash2Icon as Trash2, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { normalizeOptionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  ANONYMIZATION_FORM_ROW_CLASS,
  ANONYMIZATION_IMPORT_HINT_CLASS,
  AnonymizationDenyListFrame,
  AnonymizationEntriesHeading,
  AnonymizationEntriesPending,
  AnonymizationEntryRow,
} from "@/routes/_protected.settings/organization/-components/organization/anonymization-deny-list-card.pending";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";
import { organizationAnonymizationBlacklistOptions } from "@/routes/_protected.settings/organization/-queries/anonymization-blacklist";

type OrgAnonymizationBlacklistEntry = {
  canonical: string;
  label: string;
  variants?: readonly string[];
  enabled?: boolean;
};

type UpdateBlacklistVars = {
  entries: readonly OrgAnonymizationBlacklistEntry[];
};

// Entity labels come from the pipeline package so the firm-wide
// catalog never drifts out of sync with the recogniser's known
// kinds. The wasm matcher keys gazetteer hits on canonical text
// only — the label is metadata for grouping/display — so we
// prepend a generic "miscellaneous" bucket that paste-in lists
// can land in without forcing the user to pick a category they
// don't care about.
const MISCELLANEOUS_LABEL = "miscellaneous" as const;
const LABEL_OPTIONS = [
  MISCELLANEOUS_LABEL,
  ...DEFAULT_CHAT_ANON_ENTITY_LABELS,
] as const;

type LabelOption = (typeof LABEL_OPTIONS)[number];

const DEFAULT_LABEL: LabelOption = MISCELLANEOUS_LABEL;

// Saved values stay in their canonical English form (the
// pipeline matches by string equality); the dropdown + sublabel
// render via i18n. `as const satisfies` keeps the literal key
// types so the typed `t()` accepts a single argument and the
// `satisfies TranslationKey` check fails the build if a key
// goes stale.
const LABEL_TRANSLATION_KEY = {
  miscellaneous: "common.anonymizationLabels.miscellaneous",
  person: "common.anonymizationLabels.person",
  organization: "common.anonymizationLabels.organization",
  "phone number": "common.anonymizationLabels.phoneNumber",
  address: "common.anonymizationLabels.address",
  country: "common.country",
  "email address": "common.anonymizationLabels.emailAddress",
  date: "common.anonymizationLabels.date",
  "date of birth": "common.anonymizationLabels.dateOfBirth",
  "bank account number": "common.anonymizationLabels.bankAccountNumber",
  iban: "common.anonymizationLabels.iban",
  "tax identification number":
    "common.anonymizationLabels.taxIdentificationNumber",
  "identity card number": "common.anonymizationLabels.identityCardNumber",
  "birth number": "common.anonymizationLabels.birthNumber",
  "national identification number":
    "common.anonymizationLabels.nationalIdentificationNumber",
  "social security number": "common.anonymizationLabels.socialSecurityNumber",
  "registration number": "common.anonymizationLabels.registrationNumber",
  "case number": "caseLaw.columns.caseNumber",
  "credit card number": "common.anonymizationLabels.creditCardNumber",
  "passport number": "common.anonymizationLabels.passportNumber",
  crypto: "common.anonymizationLabels.crypto",
  "monetary amount": "common.anonymizationLabels.monetaryAmount",
  "land parcel": "common.anonymizationLabels.landParcel",
  misc: "common.anonymizationLabels.miscellaneous",
} as const satisfies Record<LabelOption, TranslationKey>;

const isKnownLabel = (label: string): label is LabelOption =>
  LABEL_OPTIONS.some((option) => option === label);

/**
 * Best-effort parse of an uploaded deny list. Supports:
 *   - JSON: an array of strings (canonicals only, default label
 *     applied) or an array of `{ canonical, label?, variants? }`.
 *   - CSV: header optional; columns `canonical, label, variants`
 *     where variants are `|`-separated within a single cell.
 *   - TXT / fallback: one canonical per line.
 *
 * Returns `null` when nothing usable was found so the caller can
 * surface a single "couldn't parse the file" toast instead of
 * silently inserting empty rows.
 */
const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

const readField = (value: unknown, key: string): unknown => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  return Reflect.get(value, key);
};

const trimNonEmpty = (values: readonly string[]): string[] => {
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
};

const parseJsonItem = (
  item: unknown,
  defaultLabel: LabelOption,
): OrgAnonymizationBlacklistEntry | null => {
  if (typeof item === "string") {
    const canonical = item.trim();
    return canonical.length > 0 ? { canonical, label: defaultLabel } : null;
  }
  const rawCanonical = readField(item, "canonical");
  const canonical = typeof rawCanonical === "string" ? rawCanonical.trim() : "";
  if (canonical.length === 0) {
    return null;
  }
  const rawLabel = readField(item, "label");
  const label =
    typeof rawLabel === "string" && rawLabel.trim().length > 0
      ? rawLabel.trim()
      : defaultLabel;
  const rawVariants = readField(item, "variants");
  const variants = isStringArray(rawVariants)
    ? trimNonEmpty(rawVariants)
    : undefined;
  return {
    canonical,
    label,
    ...(variants && variants.length > 0 ? { variants } : {}),
  };
};

const parseJson = (
  trimmed: string,
  defaultLabel: LabelOption,
): OrgAnonymizationBlacklistEntry[] | null => {
  const parsed = Result.try((): unknown => JSON.parse(trimmed));
  if (Result.isError(parsed) || !Array.isArray(parsed.value)) {
    return null;
  }
  const rows: OrgAnonymizationBlacklistEntry[] = [];
  for (const item of parsed.value) {
    const entry = parseJsonItem(item, defaultLabel);
    if (entry) {
      rows.push(entry);
    }
  }
  return rows.length > 0 ? rows : null;
};

const parseCsvLine = (
  line: string,
  defaultLabel: LabelOption,
): OrgAnonymizationBlacklistEntry | null => {
  // Naive split — quoted CSV values aren't expected for PII
  // canonicals, so the unquoted parser keeps the import short
  // and predictable. Variants column uses `|` as inner
  // separator to avoid colliding with the CSV delimiter.
  const cells = line.split(/[,;]/u).map((cell) => cell.trim());
  const canonical = cells[0] ?? "";
  if (canonical.length === 0) {
    return null;
  }
  const cellLabel = cells[1];
  const label = cellLabel && cellLabel.length > 0 ? cellLabel : defaultLabel;
  const variantsCell = cells[2];
  const variants = variantsCell
    ? variantsCell
        .split("|")
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
    : undefined;
  return {
    canonical,
    label,
    ...(variants && variants.length > 0 ? { variants } : {}),
  };
};

const parseImport = (
  text: string,
  fileName: string,
  defaultLabel: LabelOption,
): OrgAnonymizationBlacklistEntry[] | null => {
  const lower = fileName.toLowerCase();
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (lower.endsWith(".json") || trimmed.startsWith("[")) {
    return parseJson(trimmed, defaultLabel);
  }

  const lines = trimmed
    .split(/\r?\n/u)
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return null;
  }

  const first = lines[0] ?? "";
  const isCsv =
    lower.endsWith(".csv") || first.includes(",") || first.includes(";");
  if (!isCsv) {
    const txtRows: OrgAnonymizationBlacklistEntry[] = [];
    for (const line of lines) {
      const canonical = line.trim();
      if (canonical.length > 0) {
        txtRows.push({ canonical, label: defaultLabel });
      }
    }
    return txtRows;
  }

  // CSV: drop an optional header row (`canonical,...`).
  const headerLooksLikeHeader =
    first.toLowerCase().split(/[,;]/u).at(0)?.trim() === "canonical";
  const dataLines = headerLooksLikeHeader ? lines.slice(1) : lines;
  const rows: OrgAnonymizationBlacklistEntry[] = [];
  for (const line of dataLines) {
    const entry = parseCsvLine(line, defaultLabel);
    if (entry) {
      rows.push(entry);
    }
  }
  return rows.length > 0 ? rows : null;
};

const dedupeByCanonical = (
  entries: readonly OrgAnonymizationBlacklistEntry[],
): OrgAnonymizationBlacklistEntry[] => {
  const seen = new Map<string, OrgAnonymizationBlacklistEntry>();
  for (const entry of entries) {
    const key = entry.canonical.toLocaleLowerCase();
    if (!seen.has(key)) {
      seen.set(key, entry);
    }
  }
  return [...seen.values()];
};

/** The stored deny list and the one save that replaces it. */
const useDenyList = () => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const blacklistOptions = organizationAnonymizationBlacklistOptions({
    organizationId: activeOrganizationId,
  });
  const blacklistQuery = useQuery(blacklistOptions);
  const blacklistView = queryView(blacklistQuery);
  // Replace the org-wide deny list. Endpoint performs a full
  // upsert: rows missing from the request are deleted, present
  // rows are upserted (keyed on lowercased canonical). Callers
  // therefore submit the full target list, not a delta.
  const saveBlacklist = resourceMutation({
    mutation: "updateAnonymizationDenyList",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ entries }: UpdateBlacklistVars) =>
      unwrapApiResponse(
        await api["organization-settings"]["anonymization-blacklist"].put({
          entries: entries.map((entry) => ({
            canonical: entry.canonical,
            label: entry.label,
            ...(entry.variants ? { variants: [...entry.variants] } : {}),
            ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
          })),
        }),
      ),
  });
  // The read a save with an unknown result was made from. Every change submits
  // the whole list, so none starts until a newer read shows what was stored.
  const [unconfirmedRead, setUnconfirmedRead] = useState<number | null>(null);
  const updateMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "AnonymizationDenyListCard.updateMutation.useSettingsMutation",
    },
    mutationFn: saveBlacklist,
    saveOrder: SETTINGS_SAVE_ORDER.anonymizationDenyList(activeOrganizationId),
    // The next change starts from the list just saved even before the
    // refreshed one arrives.
    onSuccess: (saved) => {
      queryClient.setQueryData(blacklistOptions.queryKey, saved);
    },
    onError: (error) => {
      if (isUnconfirmedWriteError(error)) {
        setUnconfirmedRead(
          queryClient.getQueryState(blacklistOptions.queryKey)?.dataUpdatedAt ??
            null,
        );
      }
    },
  });
  return {
    blacklistView,
    updateMutation,
    awaitingRead:
      unconfirmedRead !== null &&
      blacklistQuery.dataUpdatedAt === unconfirmedRead,
  };
};

export const AnonymizationDenyListCard = () => {
  const t = useTranslations();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const { blacklistView, updateMutation, awaitingRead } = useDenyList();
  const changesHeld = updateMutation.isPending || awaitingRead;

  const [pendingCanonical, setPendingCanonical] = useState("");
  const [pendingLabel, setPendingLabel] = useState<LabelOption>(DEFAULT_LABEL);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  const entries =
    blacklistView.type === "items" ? blacklistView.items.entries : undefined;
  const renderedEntries = normalizeOptionalArray(entries);

  const submitTerm = async () => {
    if (!canEdit || changesHeld) {
      return;
    }
    const canonical = pendingCanonical.trim();
    if (canonical.length === 0 || entries === undefined) {
      return;
    }
    const next = dedupeByCanonical([
      ...entries.map((entry) => ({
        canonical: entry.canonical,
        label: entry.label,
        variants: entry.variants,
        enabled: entry.enabled,
      })),
      { canonical, label: pendingLabel },
    ]);
    const saved = await Result.tryPromise({
      try: async () => await updateMutation.mutateAsync({ entries: next }),
      catch: (error) => error,
    });
    if (Result.isError(saved)) {
      getAnalytics().captureError(saved.error, {
        fingerprintKey: "AnonymizationDenyListCard.submitTerm:failure",
        scope: {
          type: "handler",
          handlerId: "AnonymizationDenyListCard.submitTerm:failure",
        },
      });
      notifyUserError(saved.error, t("errors.actionFailed"));
      return;
    }
    setPendingCanonical("");
    setPendingLabel(DEFAULT_LABEL);
    stellaToast.add({
      title: t("settings.organization.anonymization.termAddedToast", {
        value: canonical,
      }),
      type: "success",
    });
  };

  const removeEntry = (canonical: string) => {
    if (!canEdit || changesHeld || entries === undefined) {
      return;
    }

    const next: OrgAnonymizationBlacklistEntry[] = [];
    for (const entry of entries) {
      if (entry.canonical !== canonical) {
        next.push({
          canonical: entry.canonical,
          label: entry.label,
          variants: entry.variants,
          enabled: entry.enabled,
        });
      }
    }
    updateMutation.mutate(
      { entries: next },
      {
        onSuccess: () => {
          setPendingDelete(null);
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };

  const handleImportFile = async (file: File) => {
    if (!canEdit || entries === undefined) {
      return;
    }

    const textResult = await Result.tryPromise({
      try: async () => await file.text(),
      catch: (error) => error,
    });
    if (Result.isError(textResult)) {
      notifyUserError(textResult.error, t("errors.actionFailed"));
      return;
    }
    const parsed = parseImport(textResult.value, file.name, pendingLabel);
    if (!parsed || parsed.length === 0) {
      notifyUserProblem(
        "expected",
        t("settings.organization.anonymization.importParseError"),
      );
      return;
    }
    const merged = dedupeByCanonical([
      ...entries.map((entry) => ({
        canonical: entry.canonical,
        label: entry.label,
        variants: entry.variants,
        enabled: entry.enabled,
      })),
      ...parsed,
    ]);
    updateMutation.mutate(
      { entries: merged },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("settings.organization.anonymization.importSuccessToast", {
              count: parsed.length,
            }),
            type: "success",
          });
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };

  if (blacklistView.type === "error") {
    return <SettledQueryViewFeedback view={blacklistView} />;
  }

  // While the list loads, the form stands ready (its writes wait on the
  // list) and placeholder rows hold the list's place.
  const resolveAddDenyListTermDisabledReason = () => {
    if (!canEdit) {
      return t("errors.api.forbidden");
    }
    if (updateMutation.isPending) {
      return t("common.saving");
    }
    if (entries === undefined || changesHeld) {
      return t("common.loading");
    }
    return t("common.enterTerm");
  };

  const resolveImportDisabledReason = () => {
    if (!canEdit) {
      return t("errors.api.forbidden");
    }
    if (updateMutation.isPending) {
      return t("common.saving");
    }
    return t("common.loading");
  };

  return (
    <AnonymizationDenyListFrame
      feedback={<SettledQueryViewFeedback view={blacklistView} />}
      addTerm={
        <Form action={submitTerm} density="compact">
          <Input
            autoComplete="off"
            disabled={!canEdit || updateMutation.isPending || awaitingRead}
            onChange={(event) => setPendingCanonical(event.target.value)}
            placeholder={t(
              "settings.organization.anonymization.addPlaceholder",
            )}
            value={pendingCanonical}
          />
          <div className={ANONYMIZATION_FORM_ROW_CLASS}>
            <Combobox<LabelOption>
              autoHighlight
              disabled={!canEdit || updateMutation.isPending || awaitingRead}
              filter={matchesComboboxItem}
              items={[...LABEL_OPTIONS]}
              itemToStringLabel={(option) => t(LABEL_TRANSLATION_KEY[option])}
              onValueChange={(next) => {
                if (next) {
                  setPendingLabel(next);
                }
              }}
              value={pendingLabel}
            >
              <ComboboxInput
                aria-label={t(
                  "settings.organization.anonymization.labelPickerAriaLabel",
                )}
                className="h-9 min-w-0 flex-1 text-xs"
                placeholder={t(
                  "settings.organization.anonymization.labelPickerPlaceholder",
                )}
                triggerLabel={t("common.showOptions")}
              />
              <ComboboxPopup>
                <ComboboxList>
                  {(option: LabelOption) => (
                    <ComboboxItem key={option} value={option}>
                      {t(LABEL_TRANSLATION_KEY[option])}
                    </ComboboxItem>
                  )}
                </ComboboxList>
                <ComboboxEmpty>
                  {t("settings.organization.anonymization.labelPickerEmpty")}
                </ComboboxEmpty>
              </ComboboxPopup>
            </Combobox>
            <AddTermSubmitButton
              disabled={
                !canEdit ||
                pendingCanonical.trim().length === 0 ||
                entries === undefined ||
                changesHeld
              }
              disabledReason={resolveAddDenyListTermDisabledReason()}
              label={t("common.add")}
            />
          </div>
          <div className={ANONYMIZATION_FORM_ROW_CLASS}>
            <Button
              disabled={!canEdit || entries === undefined || changesHeld}
              disabledReason={resolveImportDisabledReason()}
              onClick={() => {
                openFilePicker({
                  accept:
                    ".csv,.txt,.json,text/csv,text/plain,application/json",
                  onPick: ([file]) => {
                    detached(
                      handleImportFile(file),
                      "anonymization-deny-list-card.import-file",
                    );
                  },
                });
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <UploadIcon className="size-3.5" />
              {t("common.import")}
            </Button>
            <span className={ANONYMIZATION_IMPORT_HINT_CLASS}>
              {t("settings.organization.anonymization.importHint")}
            </span>
          </div>
        </Form>
      }
      entries={
        blacklistView.type === "pending" ? (
          <AnonymizationEntriesPending />
        ) : (
          <DenyListEntries
            canEdit={canEdit}
            entries={renderedEntries}
            pending={changesHeld}
            pendingDelete={pendingDelete}
            onCancelDelete={() => setPendingDelete(null)}
            onConfirmDelete={() => {
              if (pendingDelete !== null) {
                removeEntry(pendingDelete);
              }
            }}
            onRequestDelete={setPendingDelete}
          />
        )
      }
    />
  );
};

const AddTermSubmitButton = ({
  disabled,
  disabledReason,
  label,
}: {
  disabled: boolean;
  disabledReason: string;
  label: string;
}) => {
  const t = useTranslations();
  const { pending } = useFormStatus();
  return (
    <Button
      disabled={disabled || pending}
      disabledReason={pending ? t("common.saving") : disabledReason}
      size="sm"
      type="submit"
    >
      {label}
    </Button>
  );
};

const DeleteDenyListEntryDialog = ({
  pending,
  term,
  onClose,
  onConfirm,
}: {
  pending: boolean;
  term: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) => {
  const t = useTranslations();
  return (
    <AlertDialog
      open={term !== null}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>
            {term === null
              ? null
              : t("settings.organization.anonymization.deleteConfirm", {
                  value: term,
                })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </AlertDialogClose>
          <Button
            loading={pending}
            onClick={onConfirm}
            type="button"
            variant="destructive"
          >
            {t("common.delete")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DenyListEntriesProps = {
  canEdit: boolean;
  entries: readonly {
    canonical: string;
    label: string;
  }[];
  pending: boolean;
  pendingDelete: string | null;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onRequestDelete: (canonical: string) => void;
};

const DenyListEntries = ({
  canEdit,
  entries,
  pending,
  pendingDelete,
  onCancelDelete,
  onConfirmDelete,
  onRequestDelete,
}: DenyListEntriesProps) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <>
      <AnonymizationEntriesHeading>
        {t("settings.organization.anonymization.entriesHeading", {
          count: format.number(entries.length),
        })}
      </AnonymizationEntriesHeading>
      {entries.length === 0 && (
        <div className="text-muted-foreground rounded-md border border-dashed py-6 text-center text-xs">
          {t("settings.organization.anonymization.emptyState")}
        </div>
      )}
      {entries.map((entry) => (
        <AnonymizationEntryRow
          action={
            <Button
              aria-label={t("settings.organization.anonymization.deleteAction")}
              disabled={!canEdit || pending}
              disabledReason={
                canEdit ? t("common.saving") : t("errors.api.forbidden")
              }
              onClick={() => onRequestDelete(entry.canonical)}
              size="icon"
              tooltip={t("settings.organization.anonymization.deleteAction")}
              type="button"
              variant="ghost"
            >
              <Trash2 className="size-4" />
            </Button>
          }
          canonical={
            <TruncatedText className="text-sm font-medium">
              <BidiText>{entry.canonical}</BidiText>
            </TruncatedText>
          }
          key={entry.canonical}
          label={
            isKnownLabel(entry.label)
              ? t(LABEL_TRANSLATION_KEY[entry.label])
              : entry.label
          }
        />
      ))}
      <DeleteDenyListEntryDialog
        pending={pending}
        term={pendingDelete}
        onClose={onCancelDelete}
        onConfirm={onConfirmDelete}
      />
    </>
  );
};
