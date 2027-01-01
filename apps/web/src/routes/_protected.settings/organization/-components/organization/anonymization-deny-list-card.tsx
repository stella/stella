import { useRef, useState } from "react";
import { useFormStatus } from "react-dom";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  type ChatAnonEntityLabel,
  GENERIC_CHAT_ANON_ENTITY_LABEL,
  toChatAnonEntityLabel,
} from "@stll/anonymize-chat";
import { anonymizationTermKey } from "@stll/api-contract/anonymization-term";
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
import { DecisionBar } from "@stll/ui/decision-bar";
import { openFilePicker } from "@stll/ui/file-picker";
import { Form } from "@stll/ui/form";
import { PlusIcon, Trash2Icon as Trash2, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  ANONYMIZATION_LABEL_OPTIONS,
  ANONYMIZATION_LABEL_TRANSLATION_KEY,
} from "@/lib/anonymize/entity-label";
import { api } from "@/lib/api";
import { normalizeOptionalArray } from "@/lib/arrays";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SettingsFeedbackRow } from "@/routes/_protected.settings/-components/settings-feedback-row";
import { SettingsDetails } from "@/routes/_protected.settings/-components/settings-fold";
import {
  ANONYMIZATION_KIND_CLASS,
  ANONYMIZATION_TERM_CLASS,
  AnonymizationDenyListFrame,
  AnonymizationEntriesPending,
} from "@/routes/_protected.settings/organization/-components/organization/anonymization-deny-list-card.pending";
import { organizationAnonymizationBlacklistOptions } from "@/routes/_protected.settings/organization/-queries/anonymization-blacklist";

type OrgAnonymizationBlacklistEntry = {
  canonical: string;
  label: ChatAnonEntityLabel;
  variants?: readonly string[];
};

type DenyListChange = {
  add?: readonly OrgAnonymizationBlacklistEntry[];
  /** Canonical forms of the terms to remove. */
  remove?: readonly string[];
};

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
  defaultLabel: ChatAnonEntityLabel,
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
      ? toChatAnonEntityLabel(rawLabel)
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
  defaultLabel: ChatAnonEntityLabel,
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
  defaultLabel: ChatAnonEntityLabel,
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
  const label = cellLabel ? toChatAnonEntityLabel(cellLabel) : defaultLabel;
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
  defaultLabel: ChatAnonEntityLabel,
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
    const key = anonymizationTermKey(entry.canonical);
    if (!seen.has(key)) {
      seen.set(key, entry);
    }
  }
  return [...seen.values()];
};

/** The stored deny list and the one save that changes it. */
const useDenyList = () => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const blacklistView = queryView(
    useQuery(
      organizationAnonymizationBlacklistOptions({
        organizationId: activeOrganizationId,
      }),
    ),
  );
  // A change names only its own terms, so it never depends on how fresh the
  // list on this page is.
  const updateMutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "AnonymizationDenyListCard.updateMutation.useSettingsMutation",
    },
    mutationFn: resourceMutation({
      mutation: "updateAnonymizationDenyList",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async ({ add = [], remove = [] }: DenyListChange) =>
        unwrapApiResponse(
          await api["organization-settings"]["anonymization-blacklist"].patch({
            add: add.map(({ canonical, label, variants }) => ({
              canonical,
              label,
              ...(variants ? { variants: [...variants] } : {}),
            })),
            remove: [...remove],
          }),
        ),
    }),
    saveOrder: SETTINGS_SAVE_ORDER.anonymizationDenyList(activeOrganizationId),
  });
  return { blacklistView, updateMutation };
};

export const AnonymizationDenyListCard = () => {
  const t = useTranslations();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const { blacklistView, updateMutation } = useDenyList();

  const termFieldRef = useRef<HTMLInputElement>(null);
  const [pendingCanonical, setPendingCanonical] = useState("");
  const [pendingLabel, setPendingLabel] = useState<ChatAnonEntityLabel>(
    GENERIC_CHAT_ANON_ENTITY_LABEL,
  );
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);

  const entries =
    blacklistView.type === "items" ? blacklistView.items.entries : undefined;
  const renderedEntries = normalizeOptionalArray(entries);

  const submitTerm = async () => {
    if (!canEdit || updateMutation.isPending) {
      return;
    }
    const canonical = pendingCanonical.trim();
    if (canonical.length === 0) {
      termFieldRef.current?.focus();
      return;
    }
    const saved = await Result.tryPromise({
      try: async () =>
        await updateMutation.mutateAsync({
          add: [{ canonical, label: pendingLabel }],
        }),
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
    setPendingLabel(GENERIC_CHAT_ANON_ENTITY_LABEL);
    stellaToast.add({
      title: t("settings.organization.anonymization.termAddedToast", {
        value: canonical,
      }),
      type: "success",
    });
  };

  const removeEntry = (canonical: string) => {
    if (!canEdit || updateMutation.isPending) {
      return;
    }

    updateMutation.mutate(
      { remove: [canonical] },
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
    if (!canEdit) {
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
    const saved = await Result.tryPromise({
      try: async () =>
        await updateMutation.mutateAsync({ add: dedupeByCanonical(parsed) }),
      catch: (error) => error,
    });
    if (Result.isError(saved)) {
      notifyUserError(saved.error, t("errors.actionFailed"));
      return;
    }
    stellaToast.add({
      title: t("settings.organization.anonymization.importSuccessToast", {
        count: saved.value.added,
      }),
      type: "success",
    });
  };

  // A list that could not be read offers nothing to change.
  if (blacklistView.type === "error") {
    return <SettledQueryViewFeedback view={blacklistView} />;
  }

  return (
    <AnonymizationDenyListFrame
      addTerm={
        <Form action={submitTerm} density="compact" layout="inline">
          <div className={ANONYMIZATION_TERM_CLASS}>
            <Input
              aria-label={t(
                "settings.organization.anonymization.addPlaceholder",
              )}
              autoComplete="off"
              disabled={!canEdit || updateMutation.isPending}
              onChange={(event) => setPendingCanonical(event.target.value)}
              placeholder={t(
                "settings.organization.anonymization.addPlaceholder",
              )}
              ref={termFieldRef}
              value={pendingCanonical}
            />
          </div>
          <div className={ANONYMIZATION_KIND_CLASS}>
            <Combobox<ChatAnonEntityLabel>
              autoHighlight
              disabled={!canEdit || updateMutation.isPending}
              filter={matchesComboboxItem}
              items={[...ANONYMIZATION_LABEL_OPTIONS]}
              itemToStringLabel={(option) =>
                t(ANONYMIZATION_LABEL_TRANSLATION_KEY[option])
              }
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
                className="w-full"
                triggerLabel={t("common.showOptions")}
              />
              <ComboboxPopup>
                <ComboboxList>
                  {(option: ChatAnonEntityLabel) => (
                    <ComboboxItem key={option} value={option}>
                      {t(ANONYMIZATION_LABEL_TRANSLATION_KEY[option])}
                    </ComboboxItem>
                  )}
                </ComboboxList>
                <ComboboxEmpty>
                  {t("settings.organization.anonymization.labelPickerEmpty")}
                </ComboboxEmpty>
              </ComboboxPopup>
            </Combobox>
          </div>
          <AddTermSubmitButton
            disabled={!canEdit || updateMutation.isPending}
            disabledReason={
              canEdit ? t("common.saving") : t("errors.api.forbidden")
            }
            label={t("common.add")}
          />
        </Form>
      }
      details={
        // It stands under the terms, so it waits for them.
        blacklistView.type === "pending" ? null : (
          <SettingsDetails
            details={[
              {
                text: t("settings.organization.anonymization.importHint"),
                title: t("settings.organization.anonymization.importFiles"),
              },
            ]}
          />
        )
      }
      importAction={
        <Button
          disabled={!canEdit || updateMutation.isPending}
          disabledReason={
            canEdit ? t("common.saving") : t("errors.api.forbidden")
          }
          onClick={() => {
            openFilePicker({
              accept: ".csv,.txt,.json,text/csv,text/plain,application/json",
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
          variant="ghost"
        >
          <UploadIcon />
          {t("common.import")}
        </Button>
      }
    >
      <SettingsFeedbackRow view={blacklistView} />
      {blacklistView.type === "pending" && <AnonymizationEntriesPending />}
      {(blacklistView.type === "items" || blacklistView.type === "empty") && (
        <DenyListEntries
          canEdit={canEdit}
          entries={renderedEntries}
          pending={updateMutation.isPending}
          pendingDelete={pendingDelete}
          onCancelDelete={() => setPendingDelete(null)}
          onConfirmDelete={() => {
            if (pendingDelete !== null) {
              removeEntry(pendingDelete);
            }
          }}
          onRequestDelete={setPendingDelete}
        />
      )}
    </AnonymizationDenyListFrame>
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
      variant="ghost"
    >
      <PlusIcon />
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
          <AlertDialogTitle>
            {term === null
              ? null
              : t("settings.organization.anonymization.deleteTitle", {
                  value: term,
                })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("settings.organization.anonymization.deleteConsequence")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </AlertDialogClose>
            }
            main={
              <Button
                loading={pending}
                onClick={onConfirm}
                type="button"
                variant="destructive"
              >
                {t("settings.organization.anonymization.deleteAction")}
              </Button>
            }
          />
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

  return (
    <>
      {!canEdit && entries.length === 0 && (
        <SettingsPanel>
          <p className="text-muted-foreground text-sm">
            {t("settings.organization.anonymization.emptyState")}
          </p>
        </SettingsPanel>
      )}
      {entries.map((entry) => (
        <SettingsRow
          description={t(
            ANONYMIZATION_LABEL_TRANSLATION_KEY[
              toChatAnonEntityLabel(entry.label)
            ],
          )}
          key={entry.canonical}
          title={<BidiText>{entry.canonical}</BidiText>}
        >
          <Button
            aria-label={t("settings.organization.anonymization.deleteAction")}
            // The bin's edge under the words of the actions above it.
            className="me-0.5"
            disabled={!canEdit || pending}
            disabledReason={
              canEdit ? t("common.saving") : t("errors.api.forbidden")
            }
            onClick={() => onRequestDelete(entry.canonical)}
            size="icon-sm"
            tooltip={t("settings.organization.anonymization.deleteAction")}
            type="button"
            variant="ghost"
          >
            <Trash2 className="size-4" />
          </Button>
        </SettingsRow>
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
