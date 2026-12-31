import { useId, useRef, useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Checkbox } from "@stll/ui/checkbox";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import { DialogFormState } from "@stll/ui/dialog";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { DocumentIcon } from "@/components/document-icon";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { EntityOptionLabel } from "@/components/workspaces/entity-option-label";
import {
  documentsAddedAfter,
  filterVisibleDocuments,
  pickableDocuments,
} from "@/components/workspaces/matter-document-picker.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { byActivity, openedDocuments } from "@/lib/workspaces/document-recency";
import { workspaceFilesOptions } from "@/lib/workspaces/queries/entities";
import type { WorkspaceFile } from "@/lib/workspaces/queries/entities";

type MatterDocumentPickerProps = {
  workspaceId: string;
  pickedEntityIds: string[];
  maxPicked?: number;
  disabled?: boolean;
  label?: string;
  /** A document of the matter that already has another part in the form. */
  excludedEntityId?: string | null;
  /** Sets the documents added after one of the matter's apart, under `note`. */
  later?: { thanEntityId: string | null; note: string } | undefined;
  onChange: (entityIds: string[]) => void;
};

/**
 * The matter's stored DOCX/PDF documents to pick from: one document is a
 * searchable single choice, several a searchable checkbox list.
 */
export const MatterDocumentPicker = ({
  workspaceId,
  pickedEntityIds,
  onChange,
  maxPicked = 5,
  disabled = false,
  label,
  excludedEntityId = null,
  later,
}: MatterDocumentPickerProps) => {
  const t = useTranslations();
  const headingId = useId();
  const laterNoteId = useId();
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const [initialPickedEntityIds] = useState(() => [...pickedEntityIds]);
  const client = useQueryClient();
  const filesQuery = useQuery(workspaceFilesOptions(workspaceId));
  const filesView = queryView(filesQuery);
  useQueryViewError(filesView, "MatterDocumentPicker:query");
  switch (filesView.type) {
    case "pending":
    case "error":
      return <QueryViewFeedback view={filesView} />;
    case "empty":
    case "items":
      break;
    default:
      filesView satisfies never;
      return panic("Unhandled matter document query state");
  }
  // Read: an empty matter has no files, not a missing answer.
  const allFiles = filesView.type === "items" ? filesView.items : [];
  const files = byActivity(
    allFiles.filter(({ entityId }) => entityId !== excludedEntityId),
    openedDocuments(client, workspaceId),
    (file) => file.uploadedAt,
  );

  const formState = (
    <DialogFormState
      dirty={
        pickedEntityIds.length !== initialPickedEntityIds.length ||
        pickedEntityIds.some((id) => !initialPickedEntityIds.includes(id))
      }
      onDiscard={() => {
        onChange(initialPickedEntityIds);
        setSearch("");
      }}
    />
  );
  const heading = label ?? t("templates.prefillMatterDocuments");

  if (maxPicked === 1) {
    return (
      <>
        {formState}
        <SingleDocumentPicker
          disabled={disabled}
          documents={pickableDocuments(files)}
          label={heading}
          onChange={(entityId) => onChange(entityId === null ? [] : [entityId])}
          pickedEntityId={pickedEntityIds.at(0) ?? null}
        />
      </>
    );
  }

  const query = toSearchQuery(search);
  const laterIds = documentsAddedAfter(allFiles, later?.thanEntityId ?? null);
  const documents = filterVisibleDocuments(
    files.filter(({ entityId }) => !laterIds.has(entityId)),
    query,
  );
  const laterDocuments = filterVisibleDocuments(
    files.filter(({ entityId }) => laterIds.has(entityId)),
    query,
  );
  const toggle = (entityId: string) => {
    if (pickedEntityIds.includes(entityId)) {
      onChange(pickedEntityIds.filter((id) => id !== entityId));
      return;
    }
    if (pickedEntityIds.length >= maxPicked) {
      return;
    }
    onChange([...pickedEntityIds, entityId]);
  };
  const choices = { disabled, maxPicked, onToggle: toggle, pickedEntityIds };

  return (
    <div
      aria-labelledby={headingId}
      className="flex flex-col gap-1.5"
      role="group"
    >
      {formState}
      <QueryViewFeedback view={filesView} />
      <Label id={headingId} render={<span />}>
        {heading}
      </Label>
      <SearchField
        ref={searchFieldRef}
        aria-label={t("common.search")}
        placeholder={t("common.search")}
        clearLabel={t("common.cancel")}
        disabled={disabled}
        disabledReason={t("common.saving")}
        value={search}
        onValueChange={setSearch}
      />
      <div className="rounded-lg border">
        <ScrollArea className="max-h-36">
          <div className="flex flex-col gap-1 p-2">
            <DocumentChoices {...choices} documents={documents} />
            {documents.length + laterDocuments.length === 0 && (
              <CollectionEmpty
                filters={null}
                elsewhere={null}
                layout="inline"
                noRecords={t("workspaces.noDocxOrPdfFiles")}
                search={{
                  query,
                  onClear: () => setSearch(""),
                  field: searchFieldRef,
                }}
              />
            )}
          </div>
        </ScrollArea>
      </div>
      {later !== undefined && laterDocuments.length > 0 && (
        <div aria-labelledby={laterNoteId} role="group">
          <p
            className="text-muted-foreground py-1.5 text-xs text-pretty"
            id={laterNoteId}
          >
            {later.note}
          </p>
          <div className="rounded-lg border">
            <ScrollArea className="max-h-36">
              <div className="flex flex-col gap-1 p-2">
                <DocumentChoices {...choices} documents={laterDocuments} />
              </div>
            </ScrollArea>
          </div>
        </div>
      )}
    </div>
  );
};

type DocumentChoicesProps = {
  disabled: boolean;
  documents: readonly WorkspaceFile[];
  maxPicked: number;
  onToggle: (entityId: string) => void;
  pickedEntityIds: readonly string[];
};

const DocumentChoices = ({
  disabled,
  documents,
  maxPicked,
  onToggle,
  pickedEntityIds,
}: DocumentChoicesProps) =>
  documents.map((doc) => {
    const checked = pickedEntityIds.includes(doc.entityId);
    return (
      <Label key={doc.entityId} variant="choice">
        <Checkbox
          aria-label={doc.name ?? doc.fileName}
          checked={checked}
          disabled={
            disabled || (!checked && pickedEntityIds.length >= maxPicked)
          }
          onCheckedChange={() => onToggle(doc.entityId)}
        />
        <EntityOptionLabel
          kind="document"
          fileName={doc.fileName}
          mimeType={doc.mimeType}
          label={doc.name ?? doc.fileName}
        />
      </Label>
    );
  });

type DocumentOption = Pick<
  WorkspaceFile,
  "entityId" | "fileName" | "mimeType"
> & { label: string };

type SingleDocumentPickerProps = {
  documents: readonly WorkspaceFile[];
  pickedEntityId: string | null;
  label: string;
  disabled: boolean;
  onChange: (entityId: string | null) => void;
};

/** One document, chosen by typing its name or browsing the list. */
const SingleDocumentPicker = ({
  documents,
  pickedEntityId,
  label,
  disabled,
  onChange,
}: SingleDocumentPickerProps) => {
  const t = useTranslations();
  const id = useId();
  const options = documents.map((doc) => ({
    entityId: doc.entityId,
    fileName: doc.fileName,
    mimeType: doc.mimeType,
    label: doc.name ?? doc.fileName,
  }));
  const selected =
    options.find((option) => option.entityId === pickedEntityId) ?? null;
  return (
    <div className="flex w-full flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Combobox
        autoHighlight
        disabled={disabled}
        filter={matchesComboboxItem}
        isItemEqualToValue={(a, b) => a.entityId === b.entityId}
        items={options}
        itemToStringLabel={(item) => item.label}
        onValueChange={(option) => onChange(option?.entityId ?? null)}
        value={selected}
      >
        <ComboboxInput
          className="w-full"
          id={id}
          placeholder={t("common.search")}
          startAddon={
            selected && (
              <DocumentIcon
                className="size-4"
                fileName={selected.fileName}
                mimeType={selected.mimeType}
              />
            )
          }
          showClear={selected !== null}
          triggerLabel={t("common.showOptions")}
          clearLabel={t("common.clearSelection")}
        />
        <ComboboxPopup>
          <ComboboxList>
            {(item: DocumentOption) => (
              <ComboboxItem key={item.entityId} value={item}>
                <EntityOptionLabel
                  kind="document"
                  fileName={item.fileName}
                  mimeType={item.mimeType}
                  label={item.label}
                />
              </ComboboxItem>
            )}
          </ComboboxList>
          <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
        </ComboboxPopup>
      </Combobox>
    </div>
  );
};
