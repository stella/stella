import { createContext, useContext, useState } from "react";
import type { PropsWithChildren, ReactNode } from "react";
/**
 * Shared inline-editable field component.
 *
 * Dispatches to a type-specific widget based on the property's
 * content.type discriminant. Each widget shows a display mode by
 * default and switches to edit mode on click. Changes are committed
 * on blur/Enter and cancelled on Escape.
 *
 * Used in: PDF right panel, table cells, inspector, kanban cards.
 */

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";

import { DatePickerPopover } from "@/components/date-picker-popover";
import { DocumentIcon } from "@/components/document-icon";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { fileTabOf } from "@/components/inspector/open-entities.logic";
import Tooltip from "@/components/tooltip";
import type { EditableFieldContent } from "@/components/workspaces/edit-field-dialog";
import { fileHasThumbnail } from "@/components/workspaces/entity-utils";
import {
  FieldValue,
  type FieldValueVariant,
  IntFieldValue,
} from "@/components/workspaces/field-value";
import { FieldValueSelect } from "@/components/workspaces/field-value-select";
import { useStartWorkflow } from "@/components/workspaces/hooks/use-start-workflow";
import { commitIntFieldDraft } from "@/components/workspaces/int-field-draft.logic";
import {
  HighlightedText,
  useTableFindHighlight,
} from "@/components/workspaces/table/find-highlight";
import { tableFileStem } from "@/components/workspaces/table/table-file-name";
import {
  isCurrentStorageOwner,
  storageOwner,
} from "@/lib/account/user-scoped-storage";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { keepKeyPressLocal } from "@/lib/hotkeys";
import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";
import { toSafeId } from "@/lib/safe-id";
import type {
  EntityKind,
  SelectPropertyOption,
  WorkspaceFieldContent,
  WorkspaceProperty,
} from "@/lib/types";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

/** Told whenever an editor of the field below opens or closes. */
export const FieldEditorOpenChange = createContext<
  ((open: boolean) => void) | null
>(null);

/** Every inline editor renders inside this, so its host knows it is open. */
const OpenEditor = ({ children }: PropsWithChildren): ReactNode => {
  const onOpenChange = useContext(FieldEditorOpenChange);
  useMountEffect(() => {
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  });
  return children;
};

type EditableFieldProps = {
  workspaceId: string;
  entityId: string;
  entityKind: EntityKind;
  fieldId?: string | undefined;
  propertyId: string;
  property: WorkspaceProperty;
  content: WorkspaceFieldContent | undefined;
  displayVariant?: FieldValueVariant | undefined;
  pendingPreview?: string | null | undefined;
  readonly?: boolean;
  showDateIcon?: boolean;
  /** Fires after a successful manual save — used to lock AI cells. */
  onManualSave?: () => void;
};

export const EditableField = ({
  workspaceId,
  entityId,
  entityKind,
  fieldId,
  propertyId,
  property,
  content,
  displayVariant,
  pendingPreview,
  readonly = false,
  showDateIcon = true,
  onManualSave,
}: EditableFieldProps) => {
  const type = property.content.type;
  const resolvedDisplayVariant = displayVariant ?? "default";

  // Non-editable types
  if (
    content?.type === "error" ||
    content?.type === "pending" ||
    content?.type === "unsupported" ||
    content?.type === "clip" ||
    // Money and person render, filter, sort and calculate, but have no inline
    // editor yet: a money cell is filled by an AI column or the API, and a
    // person only by the API.
    type === "money" ||
    type === "person" ||
    // A record comes from its data source or AI column, never typed in.
    type === "record" ||
    content?.type === "record"
  ) {
    return (
      <FieldValue
        content={content}
        pendingPreview={pendingPreview}
        property={property}
        variant={resolvedDisplayVariant}
      />
    );
  }

  if (type === "file" || content?.type === "file") {
    return (
      <FileFieldDisplay
        content={content}
        displayVariant={resolvedDisplayVariant}
        entityId={entityId}
        fieldId={fieldId}
        property={property}
        propertyId={propertyId}
        workspaceId={workspaceId}
      />
    );
  }

  if (readonly) {
    return (
      <FieldValue
        content={content}
        property={property}
        variant={resolvedDisplayVariant}
      />
    );
  }

  return (
    <InlineEditor
      key={`${workspaceId}:${entityId}:${propertyId}:${type}`}
      fieldId={fieldId}
      content={content}
      displayVariant={resolvedDisplayVariant}
      entityId={entityId}
      entityKind={entityKind}
      onManualSave={onManualSave}
      property={property}
      propertyId={propertyId}
      showDateIcon={showDateIcon}
      stopPropagation={resolvedDisplayVariant === "kanban"}
      type={type}
      workspaceId={workspaceId}
    />
  );
};

// -- Inline editor --

type InlineEditorOnManualSave = (() => void) | undefined;

type InlineEditorProps = {
  fieldId: string | undefined;
  workspaceId: string;
  entityId: string;
  entityKind: EntityKind;
  propertyId: string;
  property: WorkspaceProperty;
  content: WorkspaceFieldContent | undefined;
  type: "text" | "date" | "single-select" | "multi-select" | "int";
  displayVariant: FieldValueVariant;
  showDateIcon: boolean;
  stopPropagation: boolean;
  onManualSave: InlineEditorOnManualSave;
};

type FieldWriteRequest =
  | EditableFieldContent
  | {
      type: "multi-select-change";
      version: 1;
      added: string[];
      removed: string[];
    }
  | null;

// Mutation-cache variables are unknown. A nominal write keeps null (clear)
// distinct from no pending write, without trusting arbitrary cached data.
class FieldWrite {
  readonly owner = storageOwner();
  /** The whole value the cell shows while the write is pending. */
  readonly content: EditableFieldContent | null;
  readonly request: FieldWriteRequest;
  readonly expectedFieldId: string;
  readonly previous: FieldWrite | undefined;
  savedFieldId?: string;

  get opened() {
    return this.previous?.savedFieldId ?? this.expectedFieldId;
  }

  constructor(
    expectedFieldId: string,
    previous: FieldWrite | undefined,
    content: EditableFieldContent | null,
    request: FieldWriteRequest = content,
  ) {
    this.expectedFieldId = expectedFieldId;
    this.previous =
      previous?.expectedFieldId === expectedFieldId ? previous : undefined;
    this.content = content;
    this.request = request;
  }
}

const useFieldWrites = (mutationKey: string[]) => {
  const writes = useObservedMutationState({
    filters: { mutationKey },
    select: ({ status, variables }) => {
      if (!(variables instanceof FieldWrite)) {
        return panic("Unexpected inline field write");
      }
      return isCurrentStorageOwner(variables.owner)
        ? { status, write: variables }
        : undefined;
    },
  }).filter((entry) => entry !== undefined);
  const pending = writes.findLast(({ status }) => status === "pending")?.write;
  // A later write supersedes a refused one.
  const latest = writes.at(-1);
  const refused = latest?.status === "error" ? latest.write : undefined;
  return { pending, refused };
};

const InlineEditor = ({
  fieldId = "empty",
  workspaceId,
  entityId,
  entityKind,
  propertyId,
  property,
  content: stored,
  type,
  displayVariant,
  showDateIcon,
  stopPropagation,
  onManualSave,
}: InlineEditorProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const startWorkflow = useStartWorkflow(workspaceId);

  const key = `field:${workspaceId}:${entityId}:${propertyId}`;
  const mutationKey = [key];
  // A virtualized row may remount or the same field may open in a second
  // view. Compare the next edit with the latest submitted replacement.
  const { pending, refused } = useFieldWrites(mutationKey);
  const content = pending ? (pending.content ?? undefined) : stored;
  const refusedFieldId = refused?.opened ?? "empty";

  const upsertField = useMutation({
    mutationKey,
    scope: { id: key },
    mutationFn: async (write: FieldWrite) => {
      const { owner, request, opened: expectedFieldId } = write;
      if (!isCurrentStorageOwner(owner)) {
        return;
      }
      const response = await api
        .fields({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .post({
          propertyId: toSafeId<"property">(propertyId),
          entityId: toSafeId<"entity">(entityId),
          content: request,
          expectedFieldId:
            expectedFieldId === "empty"
              ? "empty"
              : toSafeId<"field">(expectedFieldId),
        });
      const saved = unwrapApiResponse(response);
      if (saved.fieldId !== undefined) {
        write.savedFieldId = saved.fieldId ?? "empty";
      }
    },
    onSettled: async (_data, _error, write) => {
      if (
        !isCurrentStorageOwner(write.owner) ||
        queryClient.isMutating({ mutationKey }) > 1
      ) {
        return;
      }
      // A refused or lost response can follow an earlier successful edit.
      // Keep the latest write pending until active readers refresh.
      await invalidateChangedEntities({
        queryClient,
        workspaceId,
        entityIds: [entityId],
      });
    },
    onSuccess: (_data, { owner }) => {
      if (!isCurrentStorageOwner(owner)) {
        return;
      }
      // Manual edit on an AI-extraction cell should latch the
      // cell so the next workflow sweep doesn't overwrite what
      // the user just wrote. Manual-input cells pass no callback
      // and never re-run AI on themselves, so the call is a no-op
      // there.
      onManualSave?.();
      // Folders can't have AI-derived metadata
      if (entityKind === "folder") {
        return;
      }
      // Trigger dependent AI columns after manual edit
      detached(
        startWorkflow({ entityIds: [entityId] }),
        "editable-field.start-workflow",
      );
    },
    onError: (error, { owner }) => {
      if (isCurrentStorageOwner(owner)) {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
  });

  const save = (
    newContent: EditableFieldContent | null,
    request?: FieldWriteRequest,
    opened = fieldId,
  ) => {
    upsertField.mutate(new FieldWrite(opened, pending, newContent, request));
  };

  const discardRefused = () => {
    const mutations = queryClient.getMutationCache();
    for (const mutation of mutations.findAll({
      mutationKey,
      status: "error",
    })) {
      mutations.remove(mutation);
    }
  };

  if (type === "text") {
    return (
      <InlineTextEditor
        displayVariant={displayVariant}
        loadValue={async () => {
          if (pending) {
            return {
              value:
                pending.content?.type === "text" ? pending.content.value : "",
              opened: pending.expectedFieldId,
            };
          }
          const entity = await queryClient.query(
            entityOptions(workspaceId, entityId),
          );
          const field = entity.fields.find(
            (candidate) => candidate.propertyId === propertyId,
          );
          return {
            value: field?.content.type === "text" ? field.content.value : "",
            opened: field?.id ?? "empty",
          };
        }}
        onLoadError={(error) => {
          notifyUserError(error, t("errors.actionFailed"));
        }}
        onDiscardRefused={discardRefused}
        onSave={(value, opened) =>
          save({ type: "text", version: 1, value }, undefined, opened)
        }
        refusedFieldId={refusedFieldId}
        property={property}
        refusedDraft={
          refused?.content?.type === "text" ? refused.content.value : null
        }
        stopPropagation={stopPropagation}
        value={content?.type === "text" ? content.value : ""}
      />
    );
  }

  if (type === "date") {
    return (
      <InlineDateEditor
        displayVariant={displayVariant}
        onSave={(value) => save({ type: "date", version: 1, value })}
        property={property}
        showDateIcon={showDateIcon}
        stopPropagation={stopPropagation}
        value={content?.type === "date" ? content.value : null}
      />
    );
  }

  if (type === "int") {
    return (
      <InlineIntEditor
        currency={content?.type === "int" ? content.currency : null}
        displayVariant={displayVariant}
        onDiscardRefused={discardRefused}
        property={property}
        fieldId={fieldId}
        refusedFieldId={refusedFieldId}
        onSave={(value, currency, opened) =>
          // An int has no empty value, so a cleared cell sends null content.
          save(
            value === null
              ? null
              : { type: "int", version: 1, value, currency },
            undefined,
            opened,
          )
        }
        refusedDraft={refused ? intDraft(refused.content) : null}
        stopPropagation={stopPropagation}
        value={content?.type === "int" ? content.value : null}
      />
    );
  }

  const options =
    property.content.type === "single-select" ||
    property.content.type === "multi-select"
      ? property.content.options
      : [];
  if (type === "single-select") {
    return (
      <InlineSelectEditor
        content={content}
        displayVariant={displayVariant}
        onChange={(value) => save({ type: "single-select", version: 1, value })}
        options={options}
        property={property}
        stopPropagation={stopPropagation}
        type="single-select"
        value={content?.type === "single-select" ? content.value : null}
      />
    );
  }

  const selected = content?.type === "multi-select" ? content.value : [];
  return (
    <InlineSelectEditor
      content={content}
      displayVariant={displayVariant}
      onChange={(value) =>
        save(
          { type: "multi-select", version: 1, value },
          {
            type: "multi-select-change",
            version: 1,
            added: value.filter((option) => !selected.includes(option)),
            removed: selected.filter((option) => !value.includes(option)),
          },
        )
      }
      options={options}
      property={property}
      stopPropagation={stopPropagation}
      type="multi-select"
      value={selected}
    />
  );
};

// -- Select inline editor --
//
// Mirrors the text/int editors: a lightweight display by default, swapping to
// the live (heavy, Base UI) select only on click. Keeping every select cell as
// a display avoids mounting dozens of live dropdowns at once in the table.

type InlineSelectEditorProps = (
  | {
      type: "single-select";
      value: string | null | string[];
      onChange: (value: string | null) => void;
    }
  | {
      type: "multi-select";
      value: string | null | string[];
      onChange: (value: string[]) => void;
    }
) & {
  options: SelectPropertyOption[];
  property: WorkspaceProperty;
  content: WorkspaceFieldContent | undefined;
  displayVariant: FieldValueVariant;
  stopPropagation: boolean;
};

const InlineSelectEditor = (props: InlineSelectEditorProps) => {
  const { property, content, displayVariant, stopPropagation } = props;
  const [editing, setEditing] = useState<InlineSelectEditorProps | null>(null);

  if (!editing) {
    const isEmpty =
      content?.type !== props.type ||
      (content.type === "single-select"
        ? content.value === null
        : content.value.length === 0);
    return (
      <Button
        className="block w-full min-w-0"
        onClick={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
          setEditing(props);
        }}
        onKeyDown={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
        }}
        variant="plain"
      >
        <TruncatedText className="hover:bg-muted rounded-sm px-2 py-1 text-sm">
          {isEmpty ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <FieldValue
              content={content}
              property={property}
              variant={displayVariant}
            />
          )}
        </TruncatedText>
      </Button>
    );
  }

  const onOpenChange = (open: boolean) => {
    if (!open) {
      setEditing(null);
    }
  };

  if (editing.type === "single-select") {
    const select = (
      <FieldValueSelect
        defaultOpen
        label={property.name}
        onChange={editing.onChange}
        onOpenChange={onOpenChange}
        options={props.options}
        type="single-select"
        value={props.value}
      />
    );

    return (
      <OpenEditor>
        {stopPropagation ? (
          <ContainedFieldControl>{select}</ContainedFieldControl>
        ) : (
          select
        )}
      </OpenEditor>
    );
  }

  const select = (
    <FieldValueSelect
      defaultOpen
      label={property.name}
      onChange={
        props.type === "multi-select" ? props.onChange : editing.onChange
      }
      onOpenChange={onOpenChange}
      options={props.options}
      type="multi-select"
      value={props.value}
    />
  );

  return (
    <OpenEditor>
      {stopPropagation ? (
        <ContainedFieldControl>{select}</ContainedFieldControl>
      ) : (
        select
      )}
    </OpenEditor>
  );
};

// -- Date inline editor --

const InlineDateEditor = ({
  value,
  displayVariant,
  onSave,
  property,
  showDateIcon,
  stopPropagation,
}: {
  value: string | null;
  displayVariant: FieldValueVariant;
  onSave: (value: string | null) => void;
  property: WorkspaceProperty;
  showDateIcon: boolean;
  stopPropagation: boolean;
}) => {
  const [editing, setEditing] = useState<{ save: typeof onSave } | null>(null);

  if (!editing) {
    return (
      <Button
        className="block w-full min-w-0"
        onClick={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
          setEditing({ save: onSave });
        }}
        onKeyDown={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
        }}
        variant="plain"
      >
        <TruncatedText className="hover:bg-muted rounded-sm px-2 py-1 text-sm">
          <FieldValue
            content={{ type: "date", version: 1, value }}
            property={property}
            variant={displayVariant}
          />
        </TruncatedText>
      </Button>
    );
  }

  const picker = (
    <DatePickerPopover
      day="organization"
      defaultOpen
      onOpenChange={(open) => {
        if (!open) {
          setEditing(null);
        }
      }}
      onChange={(newValue) => {
        // Skip no-op saves to avoid unnecessary API calls and AI workflow re-runs
        if (newValue !== value) {
          editing.save(newValue);
        }
        setEditing(null);
      }}
      showIcon={showDateIcon}
      value={value}
    />
  );

  return (
    <OpenEditor>
      {stopPropagation ? (
        <ContainedFieldControl>{picker}</ContainedFieldControl>
      ) : (
        picker
      )}
    </OpenEditor>
  );
};

// -- Text inline editor --

type TextEditorState =
  | { status: "display" }
  | { status: "loading" }
  | {
      status: "editing";
      draft: string;
      /** The value the draft started from; `null` when a save was refused. */
      opened: string;
      originalValue: string | null;
    };

const InlineTextEditor = ({
  value,
  displayVariant,
  loadValue,
  refusedFieldId,
  onDiscardRefused,
  onLoadError,
  onSave,
  property,
  refusedDraft,
  stopPropagation,
}: {
  value: string;
  /** What the last save sent when it was refused; the editor stays open on it. */
  refusedDraft: string | null;
  onDiscardRefused: () => void;
  loadValue: () => Promise<{ value: string; opened: string }>;
  refusedFieldId: string;
  onLoadError: (error: unknown) => void;
  displayVariant: FieldValueVariant;
  onSave: (value: string, opened: string) => void;
  property: WorkspaceProperty;
  stopPropagation: boolean;
}) => {
  const t = useTranslations();
  const [local, setState] = useState<TextEditorState>({ status: "display" });
  const state: TextEditorState =
    local.status === "display" && refusedDraft !== null
      ? {
          status: "editing",
          draft: refusedDraft,
          opened: refusedFieldId,
          originalValue: null,
        }
      : local;

  if (state.status !== "editing") {
    return (
      <Button
        className="block w-full min-w-0"
        data-open-expanded-cell
        disabled={state.status === "loading"}
        disabledReason={t("common.loading")}
        onBlur={() => {
          setState((current) =>
            current.status === "loading" ? { status: "display" } : current,
          );
        }}
        onClick={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
          // Pointer clicks do not focus buttons in every browser. Leaving
          // this trigger must retire its request before autofocus can commit
          // a different cell's unfinished draft.
          event.currentTarget.focus({ preventScroll: true });
          const loading = { status: "loading" } as const;
          setState(loading);
          const open = async () => {
            const result = await Result.tryPromise(loadValue);
            if (result.isErr()) {
              onLoadError(result.error);
            }
            setState((current) => {
              if (current !== loading) {
                return current;
              }
              return result.isErr()
                ? { status: "display" }
                : {
                    status: "editing",
                    draft: result.value.value,
                    opened: result.value.opened,
                    originalValue: result.value.value,
                  };
            });
          };
          detached(open(), "editable-field.load-text");
        }}
        onKeyDown={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
        }}
        variant="plain"
      >
        <TruncatedText className="hover:bg-muted rounded-sm px-2 py-1 text-sm">
          {value ? (
            <FieldValue
              content={{ type: "text", version: 1, value }}
              property={property}
              variant={displayVariant}
            />
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </TruncatedText>
      </Button>
    );
  }

  return (
    <OpenEditor>
      <Textarea
        aria-label={property.name}
        // A reopened draft must not take focus from the cell being edited now.
        autoFocus={local.status === "editing"}
        className="min-w-0"
        fieldSizing="fixed"
        dir={contentDir(state.draft)}
        onBlur={() => {
          const trimmed = state.draft.trim();
          if (
            state.draft !== state.originalValue &&
            trimmed !== state.originalValue
          ) {
            onSave(trimmed, state.opened);
          }
          setState({ status: "display" });
        }}
        onChange={(e) =>
          setState({
            status: "editing",
            draft: e.target.value,
            originalValue: state.originalValue,
            opened: state.opened,
          })
        }
        onClick={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
        }}
        onKeyDown={(e) => {
          if (stopPropagation) {
            e.stopPropagation();
          }
          if (e.key === "Escape") {
            onDiscardRefused();
            setState({ status: "display" });
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        rows={2}
        value={state.draft}
      />
    </OpenEditor>
  );
};

// -- Int inline editor --

type IntEditorState =
  | { status: "display" }
  | { status: "editing"; draft: string; invalid: boolean; opened: string };

/** The draft that stands for an int cell's content; an empty cell is blank. */
const intDraft = (content: EditableFieldContent | null) => {
  if (content === null) {
    return "";
  }
  return content.type === "int" ? String(content.value) : null;
};

const InlineIntEditor = ({
  fieldId,
  refusedFieldId,
  value,
  currency,
  displayVariant,
  onDiscardRefused,
  onSave,
  property,
  refusedDraft,
  stopPropagation,
}: {
  property: WorkspaceProperty;
  /** What the last save sent when it was refused; the editor stays open on it. */
  refusedDraft: string | null;
  onDiscardRefused: () => void;
  /** The stored value; `null` is an empty cell, distinct from a stored 0. */
  value: number | null;
  currency: string | null;
  displayVariant: FieldValueVariant;
  /** `null` clears the cell. */
  fieldId: string;
  refusedFieldId: string;
  onSave: (
    value: number | null,
    currency: string | null,
    opened: string,
  ) => void;
  stopPropagation: boolean;
}) => {
  const t = useTranslations();
  const [local, setState] = useState<IntEditorState>({ status: "display" });
  const state: IntEditorState =
    local.status === "display" && refusedDraft !== null
      ? {
          status: "editing",
          draft: refusedDraft,
          invalid: false,
          opened: refusedFieldId,
        }
      : local;

  if (state.status === "display") {
    return (
      <Button
        className="block w-full min-w-0"
        onClick={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
          setState({
            status: "editing",
            draft: value === null ? "" : String(value),
            opened: fieldId,
            invalid: false,
          });
        }}
        onKeyDown={(event) => {
          if (stopPropagation) {
            event.stopPropagation();
          }
        }}
        variant="plain"
      >
        <span className="hover:bg-muted block rounded-sm px-2 py-1 text-sm">
          {value === null ? (
            <span className="text-muted-foreground">—</span>
          ) : (
            <IntFieldValue
              content={{ type: "int", version: 1, value, currency }}
              variant={displayVariant}
            />
          )}
        </span>
      </Button>
    );
  }

  const commit = () => {
    const result = commitIntFieldDraft(state.draft, value);
    if (result.kind === "invalid") {
      setState({ ...state, invalid: true });
      return;
    }
    if (result.kind === "save") {
      onSave(result.value, currency, state.opened);
    } else {
      onDiscardRefused();
    }
    setState({ status: "display" });
  };

  return (
    <OpenEditor>
      <span className="flex min-w-0 flex-col gap-1">
        <Input
          aria-label={property.name}
          aria-invalid={state.invalid}
          // A reopened draft must not take focus from the cell being edited now.
          autoFocus={local.status === "editing"}
          className="h-8 text-sm"
          dir="ltr"
          inputMode="numeric"
          onBlur={commit}
          onChange={(e) =>
            setState({ ...state, draft: e.target.value, invalid: false })
          }
          onClick={(event) => {
            if (stopPropagation) {
              event.stopPropagation();
            }
          }}
          onKeyDown={(e) => {
            if (stopPropagation) {
              e.stopPropagation();
            }
            if (e.key === "Escape") {
              onDiscardRefused();
              setState({ status: "display" });
            }
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
          value={state.draft}
        />
        {state.invalid ? (
          <span className="text-destructive text-xs" role="alert">
            {t("workspaces.fields.wholeNumberOnly")}
          </span>
        ) : null}
      </span>
    </OpenEditor>
  );
};

type ContainedFieldControlProps = {
  children: ReactNode;
};

const ContainedFieldControl = ({ children }: ContainedFieldControlProps) => (
  <span
    className="inline-flex min-w-0"
    onClick={(event) => event.stopPropagation()}
    onKeyDown={keepKeyPressLocal}
    role="presentation"
  >
    {children}
  </span>
);

type FileFieldDisplayProps = {
  content: WorkspaceFieldContent | undefined;
  displayVariant: FieldValueVariant;
  entityId: string;
  fieldId: string | undefined;
  property: WorkspaceProperty;
  propertyId: string;
  workspaceId: string;
};

const FileFieldDisplay = ({
  content,
  displayVariant,
  entityId,
  fieldId,
  property,
  propertyId,
  workspaceId,
}: FileFieldDisplayProps) => {
  if (content?.type !== "file" || fieldId === undefined) {
    return (
      <FieldValue
        content={content}
        property={property}
        variant={displayVariant}
      />
    );
  }

  if (displayVariant !== "table") {
    return (
      <FieldValue
        content={content}
        property={property}
        variant={displayVariant}
      />
    );
  }

  return (
    <TableFileField
      content={content}
      entityId={entityId}
      fieldId={fieldId}
      propertyId={propertyId}
      workspaceId={workspaceId}
    />
  );
};

type TableFileFieldProps = {
  content: Extract<WorkspaceFieldContent, { type: "file" }>;
  entityId: string;
  fieldId: string;
  propertyId: string;
  workspaceId: string;
};

const TableFileField = ({
  content,
  entityId,
  fieldId,
  workspaceId,
  propertyId,
}: TableFileFieldProps) => {
  const openFile = useInspectorTabsStore((s) => s.openFile);
  const thumbnail = {
    fieldId,
    hasThumbnail: fileHasThumbnail(content),
    workspaceId,
  };

  return (
    <Tooltip
      content={content.fileName}
      render={
        <Button
          aria-label={content.fileName}
          className="max-w-full min-w-0"
          onClick={() =>
            openFile(
              fileTabOf({
                content,
                entityId,
                fieldId,
                label: content.fileName,
                propertyId,
                workspaceId,
              }),
            )
          }
          variant="plain"
        />
      }
    >
      <span className="hover:bg-muted grid grid-cols-[1rem_minmax(0,1fr)] items-center gap-1.5 rounded-sm px-1 py-0.5">
        <DocumentIcon
          className="size-3.5 shrink-0"
          fileName={content.fileName}
          mimeType={content.mimeType}
          thumbnail={thumbnail}
        />
        {/* The name, not the icon, sets the chip's baseline, so a wrapped
          row lines the name up with its neighbours' first lines. */}
        <TableFileName fileName={content.fileName} propertyId={propertyId} />
      </span>
    </Tooltip>
  );
};

/** The end of a name that always shows: "…_2018", "…le_4". */
const FILE_NAME_END_LENGTH = 5;
const fileNameGraphemes = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

type TableFileNameProps = { fileName: string; propertyId: string };

/**
 * A name cut in the middle. Files of one matter tend to start alike and differ
 * at the end, so an ellipsis at the end hides what tells them apart. The type
 * is left to the icon. Copying still yields the whole name.
 */
const TableFileName = ({ fileName, propertyId }: TableFileNameProps) => {
  const highlight = useTableFindHighlight();
  if (highlight?.columnIds.has(propertyId)) {
    return (
      <BidiText as="span" className="min-w-0 self-baseline text-start">
        <TruncatedText hint={false}>
          <HighlightedText columnId={propertyId} text={fileName} />
        </TruncatedText>
      </BidiText>
    );
  }
  const name = tableFileStem(fileName);
  const extension = fileName.slice(name.length);
  const cut =
    Array.from(fileNameGraphemes.segment(name)).at(-FILE_NAME_END_LENGTH)
      ?.index ?? 0;
  return (
    <BidiText
      as="span"
      className="flex min-w-0 self-baseline text-start"
      // A cell that wraps its content joins the two parts again.
      data-file-name=""
    >
      <TruncatedText hint={false}>
        <HighlightedText columnId={propertyId} text={name.slice(0, cut)} />
      </TruncatedText>
      <span className="shrink-0 whitespace-pre">
        <HighlightedText columnId={propertyId} text={name.slice(cut)} />
        <span className="sr-only">{extension}</span>
      </span>
    </BidiText>
  );
};
