import { Suspense, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import type { Editor } from "@tiptap/react";
import { useTranslations } from "use-intl";

import { PROPERTY_DEPENDENCIES_PER_PROPERTY_MAX } from "@stll/api-contract";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { stableStringify } from "@stll/stable-stringify";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { PlusIcon, RouteIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { containedHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import Tooltip from "@/components/tooltip";
import { usePropertiesCountLimit } from "@/components/workspaces/hooks/use-limits";
import { useStartWorkflow } from "@/components/workspaces/hooks/use-start-workflow";
import {
  COMPOSER_CARD_CLASS,
  ReadingFromRow,
  RefusalNote,
  TypeChangeWarning,
  TypeChipsRow,
  usePropertyComposerChipDefinitions,
} from "@/components/workspaces/properties/composer-primitives";
import type {
  FileChip,
  PropertyComposerContentType,
} from "@/components/workspaces/properties/composer-primitives";
import { InlineOptionEditor } from "@/components/workspaces/properties/inline-option-editor";
import { missingOptions } from "@/components/workspaces/properties/inline-option-editor.logic";
import type { MissingOption } from "@/components/workspaces/properties/inline-option-editor.logic";
import { PropertyPromptInput } from "@/components/workspaces/properties/property-input/input";
import type { PropertyPromptFieldHandle } from "@/components/workspaces/properties/property-input/input";
import {
  isPropertyComposerContentType,
  propertyToolAction,
} from "@/components/workspaces/property-utils";
import { ADD_COLUMN_RAIL_PLUS_CLASS_NAME } from "@/components/workspaces/table/add-column-rail";
import {
  buildDocTypeGate,
  docTypeGateLabel,
  resolveDocumentTypeClassifier,
} from "@/components/workspaces/table/group-columns";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { optionsInUseNames, optionsInUseOf } from "@/lib/errors/api";
import type { OptionInUse } from "@/lib/errors/api";
import { useCallerFeatureEnabled } from "@/lib/organization/feature-access/access";
import {
  CapabilityAction,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import type {
  PropertyDependency,
  SelectPropertyOption,
  WorkspaceProperty,
} from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  useCreateProperty,
  useSuggestPrompt,
  useUpdateProperty,
} from "@/lib/workspaces/mutations/properties";
import { usePropertyDisplayName } from "@/lib/workspaces/property-display-name";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";

type CreatePropertyProps = {
  workspaceId: string;
  /**
   * Visual presentation of the trigger:
   *  - `icon` (default): bare "+" button used in the table's
   *    column-header row, where space is tight and the label
   *    would dominate the column.
   *  - `labelled`: full "+ Nový sloupec" pill used in the view
   *    toolbar so the action is discoverable next to the other
   *    chip-shaped controls.
   *  - `panel`: full-width action used in side panels.
   *  - `blank-cell`: full-cell action used in the table's
   *    trailing add-column track.
   *  - `rail`: full-height table add-column rail. The whole gutter
   *    is clickable and the visible + is only an affordance.
   *  - `none`: no built-in trigger. The caller controls `open` /
   *    `onOpenChange` and renders its own trigger (used by the
   *    column popover's "Edit column…" item).
   */
  triggerVariant?:
    "icon" | "labelled" | "panel" | "blank-cell" | "rail" | "none";
  extractionContext?: {
    entityId: string;
    filePropertyId: string | null;
  };
  /**
   * When set, the dialog opens in edit mode for the given property —
   * prefills name/type/prompt/options/fallback, and saves via the
   * update endpoint instead of create. Type changes are allowed but
   * warn the user that existing data will be cleared.
   */
  propertyId?: string;
  open?: boolean;
  onCreated?: (result: CreatePropertyResult) => void;
  onOpenChange?: (open: boolean) => void;
};

type CreatePropertyResult = {
  property: WorkspaceProperty;
  entityId?: string;
};

type BuildContentArgs = {
  contentType: PropertyComposerContentType;
  options: SelectPropertyOption[];
  fallback: string | null;
  /** The edited column's currency, kept when it stays a money column. */
  currency: string | null;
};

const buildContent = ({
  contentType,
  options,
  fallback,
  currency,
}: BuildContentArgs): Exclude<
  WorkspaceProperty["content"],
  { type: "record" }
> => {
  if (contentType === "single-select" || contentType === "multi-select") {
    return {
      version: 1,
      type: contentType,
      options,
      fallback,
    };
  }
  if (contentType === "money") {
    return { version: 1, type: "money", currency };
  }
  return { version: 1, type: contentType };
};

type ComposerContent = {
  initialContentType: PropertyComposerContentType;
  /** The edited column's currency, kept when it stays a money column. */
  editingCurrency: string | null;
};

const composerContentOf = (
  editingProperty: WorkspaceProperty | null,
): ComposerContent => {
  if (editingProperty === null) {
    return { initialContentType: "text", editingCurrency: null };
  }
  const { content } = editingProperty;
  return {
    initialContentType: isPropertyComposerContentType(content.type)
      ? content.type
      : "text",
    editingCurrency: content.type === "money" ? content.currency : null,
  };
};

const promptFromHtml = (html: string): string =>
  // Extract text via the DOM (inert `text/html` parse; scripts never run) for a
  // quick "is the prompt empty" check. Robust against nested/malformed tags that
  // a single-pass tag-stripping regex leaves behind.
  new DOMParser().parseFromString(html, "text/html").body.textContent.trim();

export const CreateProperty = ({
  workspaceId,
  triggerVariant = "icon",
  extractionContext,
  propertyId,
  open,
  onCreated,
  onOpenChange,
}: CreatePropertyProps) => {
  const t = useTranslations();
  const isLimitReached = usePropertiesCountLimit(workspaceId);
  const isEditMode = propertyId !== undefined;
  const editingPropertyQuery = useQuery({
    ...propertiesOptions(workspaceId),
    enabled: isEditMode,
    select: (properties) =>
      properties.find((property) => property.id === propertyId),
  });
  const editingProperty = queryView(editingPropertyQuery);
  useQueryViewError(editingProperty, "CreateProperty:query");
  const action = propertyToolAction(
    editingProperty.type === "items" &&
      editingProperty.refetchError === undefined
      ? editingProperty.items?.tool.type
      : undefined,
  );
  const { capabilities } = useActionCapabilities(action);
  // Both mutations are lifted out of the dialog body so an in-flight
  // request survives a close/reopen cycle. Whichever one applies is
  // chosen inside the body based on edit mode.
  const createProperty = useCreateProperty({ workspaceId });
  const updateProperty = useUpdateProperty();
  const [uncontrolledDialogOpen, setUncontrolledDialogOpen] = useState(false);
  const dialogOpen = open ?? uncontrolledDialogOpen;
  const setDialogOpen = (nextOpen: boolean) => {
    if (
      nextOpen &&
      action.capability === "ai" &&
      capabilities.ai.type !== "available"
    ) {
      return;
    }
    onOpenChange?.(nextOpen);
    if (open === undefined) {
      setUncontrolledDialogOpen(nextOpen);
    }
  };

  // The "+ create" trigger variants vanish once the workspace hits the
  // property limit. Edit mode (no built-in trigger) always renders so
  // existing columns can still be opened.
  if (isLimitReached && !isEditMode) {
    return null;
  }

  const isPending = createProperty.isPending || updateProperty.isPending;

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        // Block closing while a mutation is in flight so the request
        // can't be orphaned and re-submitted on reopen.
        if (!nextOpen && isPending) {
          return;
        }
        // The next opening starts from the stored column, without a refusal.
        updateProperty.reset();
        setDialogOpen(nextOpen);
      }}
      open={dialogOpen}
    >
      {(() => {
        if (triggerVariant === "labelled") {
          return (
            <CapabilityAction action={action} surface="control">
              {(capabilityProps) => (
                <DialogTrigger
                  render={
                    <Button
                      className="gap-1"
                      size="xs"
                      type="button"
                      variant="muted"
                    />
                  }
                  {...capabilityProps}
                >
                  <PlusIcon className="size-3" />
                  {t("workspaces.properties.newColumn")}
                </DialogTrigger>
              )}
            </CapabilityAction>
          );
        }
        if (triggerVariant === "panel") {
          return (
            <CapabilityAction action={action} surface="control">
              {(capabilityProps) => (
                <DialogTrigger
                  render={
                    <Button
                      className="text-muted-foreground hover:text-foreground hover:bg-accent flex h-full w-full flex-1 justify-start gap-2 rounded-none border-0 px-3 font-normal before:rounded-none"
                      type="button"
                      variant="ghost"
                    />
                  }
                  {...capabilityProps}
                >
                  <PlusIcon className="size-4" />
                  <TruncatedText>
                    {t("workspaces.properties.extractEntityType")}
                  </TruncatedText>
                </DialogTrigger>
              )}
            </CapabilityAction>
          );
        }
        if (triggerVariant === "icon") {
          return (
            <Tooltip
              content={t("workspaces.properties.newColumn")}
              render={(triggerProps) => (
                <CapabilityAction action={action} surface="control">
                  {(capabilityProps) => (
                    <DialogTrigger
                      {...triggerProps}
                      render={
                        <Button
                          aria-label={t("workspaces.properties.newColumn")}
                          className="flex h-full w-full items-center justify-center"
                          data-add-property-trigger
                          data-row-expansion-ignore
                          onClick={(event) => {
                            event.currentTarget.blur();
                          }}
                          variant="plain"
                        />
                      }
                      {...capabilityProps}
                    >
                      <PlusIcon className="text-muted-foreground size-4" />
                    </DialogTrigger>
                  )}
                </CapabilityAction>
              )}
            />
          );
        }
        if (triggerVariant === "blank-cell") {
          return (
            <CapabilityAction action={action} surface="control">
              {(capabilityProps) => (
                <DialogTrigger
                  render={
                    <Button
                      aria-label={t("workspaces.properties.newColumn")}
                      className="absolute inset-0 z-10"
                      data-add-property-trigger
                      data-row-expansion-ignore
                      onClick={(event) => {
                        event.currentTarget.blur();
                      }}
                      variant="plain"
                    />
                  }
                  {...capabilityProps}
                />
              )}
            </CapabilityAction>
          );
        }
        if (triggerVariant === "rail") {
          return (
            <Tooltip
              content={t("workspaces.properties.newColumn")}
              render={(triggerProps) => (
                <CapabilityAction action={action} surface="control">
                  {(capabilityProps) => (
                    <DialogTrigger
                      {...triggerProps}
                      render={
                        <Button
                          aria-label={t("workspaces.properties.newColumn")}
                          className="group/add-column-rail absolute inset-0 z-10"
                          data-add-property-trigger
                          data-row-expansion-ignore
                          onClick={(event) => {
                            event.currentTarget.blur();
                          }}
                          variant="plain"
                        >
                          <PlusIcon
                            className={ADD_COLUMN_RAIL_PLUS_CLASS_NAME}
                          />
                        </Button>
                      }
                      {...capabilityProps}
                    />
                  )}
                </CapabilityAction>
              )}
            />
          );
        }
        return null;
      })()}

      <DialogPopup className="sm:max-w-[600px]">
        {dialogOpen && (
          <Suspense fallback={<DialogLoading isEditMode={isEditMode} />}>
            <PropertyComposerBody
              createProperty={createProperty}
              onClose={() => setDialogOpen(false)}
              updateProperty={updateProperty}
              workspaceId={workspaceId}
              {...(extractionContext ? { extractionContext } : {})}
              {...(propertyId !== undefined ? { propertyId } : {})}
              {...(onCreated ? { onCreated } : {})}
            />
          </Suspense>
        )}
      </DialogPopup>
    </Dialog>
  );
};

const ColumnDialogTitle = ({ isEditMode }: { isEditMode: boolean }) => {
  const t = useTranslations();
  return (
    <DialogTitle className="sr-only">
      {isEditMode
        ? t("workspaces.properties.editColumn")
        : t("workspaces.properties.composerTitle")}
    </DialogTitle>
  );
};

const DialogLoading = ({ isEditMode }: { isEditMode: boolean }) => (
  <div className="space-y-4 p-5">
    <ColumnDialogTitle isEditMode={isEditMode} />
    <Skeleton className="h-6 w-1/3" />
    <Skeleton className="h-32 w-full" />
  </div>
);

type DialogBodyProps = {
  workspaceId: string;
  onClose: () => void;
  createProperty: ReturnType<typeof useCreateProperty>;
  updateProperty: ReturnType<typeof useUpdateProperty>;
  extractionContext?: CreatePropertyProps["extractionContext"];
  propertyId?: string;
  onCreated?: (result: CreatePropertyResult) => void;
};

type ColumnSubmitDisabledReasonOptions = {
  isMutationPending: boolean;
  hasName: boolean;
  showAiSections: boolean;
  overDependencyCap: boolean;
  hasPrompt: boolean;
  hasDependencies: boolean;
  t: (
    key:
      | "common.saving"
      | "workspaces.properties.enterColumnName"
      | "workspaces.properties.reduceDependencies"
      | "workspaces.properties.addPromptAndDependencies"
      | "workspaces.properties.completeColumnOptions",
  ) => string;
};

const columnSubmitDisabledReason = ({
  isMutationPending,
  hasName,
  showAiSections,
  overDependencyCap,
  hasPrompt,
  hasDependencies,
  t,
}: ColumnSubmitDisabledReasonOptions) => {
  if (isMutationPending) {
    return t("common.saving");
  }
  if (!hasName) {
    return t("workspaces.properties.enterColumnName");
  }
  if (showAiSections) {
    if (overDependencyCap) {
      return t("workspaces.properties.reduceDependencies");
    }
    if (!hasPrompt || !hasDependencies) {
      return t("workspaces.properties.addPromptAndDependencies");
    }
  }
  return t("workspaces.properties.completeColumnOptions");
};

const PropertyComposerBody = ({
  workspaceId,
  onClose,
  createProperty,
  updateProperty,
  extractionContext,
  propertyId,
  onCreated,
}: DialogBodyProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const displayName = usePropertyDisplayName();
  const suggestPrompt = useSuggestPrompt();
  const startWorkflow = useStartWorkflow(workspaceId);
  const submitOnce = useSingleFlight();
  const { data: properties } = useSuspenseQuery(propertiesOptions(workspaceId));

  const editingProperty =
    propertyId === undefined
      ? null
      : (properties.find((p) => p.id === propertyId) ?? null);
  const [openedAt] = useState(
    editingProperty?.updatedAt ?? editingProperty?.createdAt,
  );
  const isEditMode = propertyId !== undefined;
  // If the property vanished between trigger and render (deleted from
  // another tab), close instead of crashing on a missing record. The
  // null-render guard happens after all hooks have run so the order
  // stays stable.
  const missingForEdit = isEditMode && !editingProperty;
  useExternalSyncEffect(() => {
    if (missingForEdit) {
      onClose();
    }
  }, [missingForEdit, onClose]);

  const editingTool = editingProperty?.tool;
  const isManualEdit = editingTool?.type === "manual-input";
  const showAiSections = !isManualEdit;
  const { capabilities } = useActionCapabilities({
    capability: "ai",
    actionKind: "workflow.start",
  });
  const { initialContentType, editingCurrency } =
    composerContentOf(editingProperty);
  // An existing money column keeps its chip for everyone; offering money for
  // an AI column is the table-analysis beta, so only the AI composer asks.
  const tableAnalysisEnabled = useCallerFeatureEnabled(
    CALLER_FEATURE.tableAnalysis,
    { enabled: showAiSections },
  );
  const offerMoney = tableAnalysisEnabled || initialContentType === "money";
  const initialPromptHtml =
    editingTool?.type === "ai-model" ? editingTool.prompt : "";
  const initialOptions: SelectPropertyOption[] =
    editingProperty &&
    (editingProperty.content.type === "single-select" ||
      editingProperty.content.type === "multi-select")
      ? editingProperty.content.options
      : [];
  const initialFallback: string | null =
    editingProperty &&
    (editingProperty.content.type === "single-select" ||
      editingProperty.content.type === "multi-select")
      ? (editingProperty.content.fallback ?? null)
      : null;

  const fileProperties = properties.filter((p) => p.content.type === "file");
  const fileProperty = fileProperties.at(0);
  const extractionFileProperty =
    extractionContext?.filePropertyId !== undefined &&
    extractionContext.filePropertyId !== null
      ? (fileProperties.find(
          (property) => property.id === extractionContext.filePropertyId,
        ) ?? null)
      : null;

  // Split the existing dependencies (if editing) into file-typed (which
  // become chips) and other (which live as @-mentions in the textarea).
  // Both lists are seeded into state so an unmodified Save round-trips
  // the same dependency set instead of dropping non-file deps before
  // the editor gets a chance to fire onUpdate.
  const initialDependencySplit: { fileIds: string[]; otherIds: string[] } =
    (() => {
      if (!editingProperty || editingTool?.type !== "ai-model") {
        return { fileIds: [], otherIds: [] };
      }
      const fileIds = new Set(fileProperties.map((p) => p.id));
      const inFiles: string[] = [];
      const inOther: string[] = [];
      for (const dep of editingTool.dependencies) {
        if (fileIds.has(dep.dependsOnPropertyId)) {
          inFiles.push(dep.dependsOnPropertyId);
        } else {
          inOther.push(dep.dependsOnPropertyId);
        }
      }
      return { fileIds: inFiles, otherIds: inOther };
    })();

  const initialFileIds = (() => {
    if (editingProperty && editingTool?.type === "ai-model") {
      return initialDependencySplit.fileIds;
    }
    if (extractionContext) {
      return extractionFileProperty
        ? [extractionFileProperty.id]
        : fileProperties.map((p) => p.id);
    }
    return fileProperty ? [fileProperty.id] : [];
  })();

  // Snapshot of the original conditions per dependency. Save preserves
  // these so editing name/type/prompt doesn't silently strip conditions
  // configured via the conditions sub-modal.
  const initialDependencyConditions = (() => {
    const map = new Map<string, PropertyDependency["condition"]>();
    if (editingTool?.type === "ai-model") {
      for (const dep of editingTool.dependencies) {
        map.set(dep.dependsOnPropertyId, dep.condition);
      }
    }
    return map;
  })();

  // "Applies to" scope: gate this AI column to one Document-Type subtable by
  // depending on the classifier with a `classifier == <label>` condition (the
  // same gate a playbook run writes), so the column runs only for those docs and
  // shows only in that section. Offered only when a Document Type classifier
  // exists; null means every type (ungated).
  const classifier = resolveDocumentTypeClassifier(properties);
  const docTypeOptions =
    classifier?.content.type === "single-select"
      ? classifier.content.options
      : [];
  const initialScopeDocType = (() => {
    if (!classifier || editingTool?.type !== "ai-model") {
      return null;
    }
    const gate = editingTool.dependencies.find(
      (dependency) => dependency.dependsOnPropertyId === classifier.id,
    );
    return gate ? docTypeGateLabel(gate, classifier.id) : null;
  })();

  const [contentType, setContentType] =
    useState<PropertyComposerContentType>(initialContentType);
  const [name, setName] = useState(editingProperty?.name ?? "");
  const [prompt, setPrompt] = useState(initialPromptHtml);
  const [textareaMentions, setTextareaMentions] = useState<string[]>(
    initialDependencySplit.otherIds,
  );
  const [selectedFileIds, setSelectedFileIds] =
    useState<string[]>(initialFileIds);
  const [options, setOptions] =
    useState<SelectPropertyOption[]>(initialOptions);
  // Beside each option the name it opened with, to know a renamed one again.
  const [optionOrigins, setOptionOrigins] = useState<(string | null)[]>(() =>
    initialOptions.map(({ value }) => value),
  );
  const [fallback, setFallback] = useState<string | null>(initialFallback);
  const [scopeDocType, setScopeDocType] = useState<string | null>(
    initialScopeDocType,
  );
  const [editor, setEditor] = useState<Editor | null>(null);
  const [initialDraft] = useState(() => ({
    contentType,
    name,
    prompt,
    textareaMentions,
    selectedFileIds,
    options,
    fallback,
    scopeDocType,
  }));

  const trimmedName = name.trim();
  const promptText = promptFromHtml(prompt);
  const needsOptions =
    contentType === "single-select" || contentType === "multi-select";
  const hasValidOptions = !needsOptions || options.length > 0;
  const typeChanged = isEditMode && contentType !== initialContentType;
  const isMutationPending =
    createProperty.isPending || updateProperty.isPending;

  // Drop the fallback selection from consumers if its target option
  // was renamed/removed, or if the user switched away from a select
  // content type. The backend rejects mismatched fallbacks; sanitising
  // here keeps the UI honest without round-tripping through setState.
  const effectiveFallback = getEffectiveFallback({
    fallback,
    needsOptions,
    options,
  });

  // Keep the auto-included file chips in sync if the underlying
  // properties list changes (e.g., a file property is created from
  // another tab while the dialog is open). Derived rather than mirrored
  // so the source-of-truth state never drifts out of valid options.
  const validFileIds = new Set<string>(fileProperties.map((p) => p.id));
  const effectiveSelectedFileIds = selectedFileIds.filter((id) =>
    validFileIds.has(id),
  );

  const {
    availableFileToAdd,
    canAddDependency,
    dependencies,
    dependencyCap,
    dependencyIds,
    overDependencyCap,
  } = getPropertyDependencyState({
    classifier,
    editingTool,
    effectiveSelectedFileIds,
    fileProperties,
    initialDependencyConditions,
    initialScopeDocType,
    scopeDocType,
    textareaMentions,
  });

  // Manual properties skip the prompt + dependency requirements; the
  // user fills values by hand. Select-type rules still apply.
  const aiRequirementsMet =
    !showAiSections ||
    (promptText.length > 0 && dependencyIds.length > 0 && !overDependencyCap);
  const submitDisabledReason = columnSubmitDisabledReason({
    isMutationPending,
    hasName: trimmedName.length > 0,
    showAiSections,
    overDependencyCap,
    hasPrompt: promptText.length > 0,
    hasDependencies: dependencyIds.length > 0,
    t,
  });
  const canSubmit =
    trimmedName.length > 0 &&
    aiRequirementsMet &&
    hasValidOptions &&
    !isMutationPending;

  const promptField: PropertyPromptFieldHandle = {
    name: "prompt",
    state: { value: prompt },
    handleChange: setPrompt,
    handleBlur: () => undefined,
  };

  const submitProperty = (settled: () => void) => {
    if (
      (showAiSections && capabilities.ai.type !== "available") ||
      !canSubmit
    ) {
      settled();
      return;
    }

    if (isEditMode && editingProperty && openedAt) {
      const nextContent = buildContent({
        contentType,
        options,
        fallback: effectiveFallback,
        currency: editingCurrency,
      });
      const nextTool: Exclude<
        WorkspaceProperty["tool"],
        { type: "playbook-verdict" }
      > =
        editingTool?.type === "manual-input"
          ? { version: 1, type: "manual-input" }
          : { version: 1, type: "ai-model", prompt, dependencies };

      updateProperty.mutate(
        {
          workspaceId,
          propertyId: editingProperty.id,
          expectedUpdatedAt: openedAt,
          name: trimmedName,
          content: nextContent,
          tool: nextTool,
          showInPlace: (error) =>
            marksWholeRefusal({
              inUse: optionsInUseOf(error),
              initial: initialDraft.options,
              listsOptions: needsOptions,
              typeChanged,
            }),
        },
        {
          onSettled: settled,
          onSuccess: () => {
            // AI properties need a re-extraction after any edit since
            // the prompt, type, options, or dependencies may have
            // changed; manual properties don't have a workflow.
            if (nextTool.type === "ai-model") {
              detached(startWorkflow(), "create-property.start-workflow");
            }
            onClose();
          },
        },
      );
      return;
    }

    const isSelectType =
      contentType === "single-select" || contentType === "multi-select";

    createProperty.mutate(
      {
        name: trimmedName,
        contentType,
        toolType: "ai-model",
        prompt,
        dependencies,
        ...(isSelectType && options.length > 0
          ? { options, fallback: effectiveFallback }
          : {}),
      },
      {
        onSettled: settled,
        onSuccess: (data) => {
          const result: CreatePropertyResult = {
            property: {
              id: data.id,
              workspaceId: toSafeId<"workspace">(workspaceId),
              name: trimmedName,
              createdAt: Temporal.Now.instant().toString(),
              status: "stale",
              kinds: null,
              content: buildContent({
                contentType,
                options,
                fallback: effectiveFallback,
                currency: null,
              }),
              tool: {
                version: 1,
                type: "ai-model",
                prompt,
                dependencies,
              },
            },
            ...(extractionContext
              ? { entityId: extractionContext.entityId }
              : {}),
          };
          // Trigger the AI extraction so the new column starts populating
          // immediately. Scope to the originating entity when the dialog
          // was opened from the inspector with a file source; otherwise
          // run the whole matter.
          const workflowArgs =
            extractionContext && extractionContext.filePropertyId !== null
              ? { entityIds: [extractionContext.entityId] }
              : undefined;
          detached(
            startWorkflow(workflowArgs),
            "create-property.start-workflow",
          );
          onClose();
          onCreated?.(result);
        },
      },
    );
  };

  const handleSubmit = () => {
    detached(submitOnce.runSettled(submitProperty), "create-property.submit");
  };

  const handleAutoPrompt = (instruction: string) => {
    if (trimmedName.length === 0 || suggestPrompt.isPending) {
      return;
    }
    suggestPrompt.mutate(
      {
        workspaceId,
        name: trimmedName,
        contentType,
        instruction,
        ...(needsOptions && options.length > 0
          ? { options: options.map((o) => ({ value: o.value })) }
          : {}),
        // Send the current prompt's plain text so the LLM refines instead
        // of overwriting whatever the user already typed.
        ...(promptText.length > 0 ? { currentPrompt: promptText } : {}),
      },
      {
        onSuccess: ({ prompt: suggested }) => {
          if (!editor || editor.isDestroyed) {
            setPrompt(suggested);
            return;
          }
          editor.commands.setContent({
            type: "doc",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: suggested }],
              },
            ],
          });
        },
      },
    );
  };

  const pushOptions = (added: SelectPropertyOption[]) => {
    setOptions((prev) => [...prev, ...added]);
    setOptionOrigins((prev) => [...prev, ...added.map(() => null)]);
  };
  const removeOptionAt = (index: number) => {
    setOptions((prev) => prev.toSpliced(index, 1));
    setOptionOrigins((prev) => prev.toSpliced(index, 1));
  };
  const replaceOptionAt = (index: number, option: SelectPropertyOption) =>
    setOptions((prev) => prev.map((o, i) => (i === index ? option : o)));

  const inUse = optionsInUseOf(updateProperty.error);
  const missing = missingOptions({
    inUse,
    initial: initialDraft.options,
    options,
    origins: optionOrigins,
  });
  const { contentRef, saveRef, onRestored } = useRefusalFocus(
    updateProperty.error,
  );
  const restoreOption = (entry: MissingOption) => {
    if (entry.type === "removed") {
      setOptions((prev) => prev.toSpliced(entry.index, 0, entry.option));
      setOptionOrigins((prev) =>
        prev.toSpliced(entry.index, 0, entry.option.value),
      );
    } else {
      setOptions((prev) =>
        prev.map((option, i) =>
          i === entry.index ? { ...option, value: entry.name } : option,
        ),
      );
    }
    onRestored();
  };
  const formatNote = (
    <FormatNote
      inUse={inUse}
      listsOptions={needsOptions}
      onRestore={() => {
        setContentType(initialContentType);
        onRestored();
      }}
      typeChanged={typeChanged}
    />
  );

  if (missingForEdit) {
    return null;
  }

  return (
    <>
      <DialogFormState
        dirty={
          stableStringify({
            contentType,
            name,
            prompt,
            textareaMentions,
            selectedFileIds,
            options,
            fallback,
            scopeDocType,
          }) !== stableStringify(initialDraft)
        }
        onDiscard={() => {
          setContentType(initialDraft.contentType);
          setName(initialDraft.name);
          setPrompt(initialDraft.prompt);
          setTextareaMentions(initialDraft.textareaMentions);
          setSelectedFileIds(initialDraft.selectedFileIds);
          setOptions(initialDraft.options);
          setOptionOrigins(initialDraft.options.map(({ value }) => value));
          setFallback(initialDraft.fallback);
          setScopeDocType(initialDraft.scopeDocType);
        }}
      />
      <ColumnDialogTitle isEditMode={isEditMode} />

      <div
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-5 pb-4"
        ref={contentRef}
      >
        <Input
          aria-label={t("workspaces.properties.newColumnName")}
          autoComplete="off"
          autoFocus
          className="text-foreground placeholder:text-foreground-placeholder w-full text-base font-semibold tracking-tight"
          maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
              e.preventDefault();
              handleSubmit();
            }
          }}
          placeholder={t("workspaces.properties.untitledColumn")}
          unstyled
          value={name}
        />

        {showAiSections ? (
          <ComposerCard
            autoPromptDisabled={
              trimmedName.length === 0 || suggestPrompt.isPending
            }
            autoPromptPending={suggestPrompt.isPending}
            contentType={contentType}
            editorReady={setEditor}
            fileChips={effectiveSelectedFileIds.map((id) => {
              const file = fileProperties.find((p) => p.id === id);
              return { id, name: file === undefined ? id : displayName(file) };
            })}
            offerMoney={offerMoney}
            onAutoPrompt={handleAutoPrompt}
            onContentTypeChange={setContentType}
            onMentionsChange={setTextareaMentions}
            onRemoveFile={(id) =>
              setSelectedFileIds((prev) => prev.filter((p) => p !== id))
            }
            onSubmit={handleSubmit}
            promptField={promptField}
            propertyName={trimmedName}
            formatNote={formatNote}
            {...(availableFileToAdd.length > 0 && canAddDependency
              ? {
                  addFile: (id: string) =>
                    setSelectedFileIds((prev) => [...prev, id]),
                  availableFiles: availableFileToAdd.map((file) => ({
                    id: file.id,
                    name: displayName(file),
                  })),
                }
              : {})}
            {...(propertyId !== undefined ? { propertyId } : {})}
            workspaceId={workspaceId}
          />
        ) : (
          <ManualTypeRow
            contentType={contentType}
            offerMoney={offerMoney}
            onContentTypeChange={setContentType}
            formatNote={formatNote}
          />
        )}

        {showAiSections && overDependencyCap && (
          <p className="text-destructive px-1 text-xs" role="alert">
            {t("workspaces.properties.dependencyLimit", {
              max: format.number(dependencyCap),
            })}
          </p>
        )}

        {showAiSections && classifier && docTypeOptions.length > 0 && (
          <DocumentTypeScopeRow
            classifierName={classifier.name}
            onChange={setScopeDocType}
            options={docTypeOptions}
            value={scopeDocType}
          />
        )}

        {needsOptions && (
          <InlineOptionEditor
            fallback={effectiveFallback}
            missing={missing}
            onFallbackChange={setFallback}
            onRestore={restoreOption}
            options={options}
            pushOptions={pushOptions}
            removeOptionAt={removeOptionAt}
            replaceOptionAt={replaceOptionAt}
          />
        )}
      </div>

      <DialogFooter className="px-5 py-3">
        <DialogClose render={<Button size="sm" variant="ghost" />}>
          {t("common.cancel")}
        </DialogClose>
        <CapabilityAction
          action={
            showAiSections
              ? { capability: "ai", actionKind: "workflow.start" }
              : { capability: null }
          }
          surface="control"
        >
          {(capabilityProps) => (
            <Button
              disabled={!canSubmit}
              disabledReason={submitDisabledReason}
              loading={isMutationPending}
              onClick={containedHandler(saveRef, handleSubmit)}
              ref={saveRef}
              size="sm"
              {...capabilityProps}
            >
              {isEditMode
                ? t("common.saveChanges")
                : t("workspaces.properties.createColumn")}
            </Button>
          )}
        </CapabilityAction>
      </DialogFooter>
    </>
  );
};

type MarksWholeRefusalArgs = {
  inUse: readonly OptionInUse[];
  /** The options as the window opened with them: only these it can mark. */
  initial: readonly SelectPropertyOption[];
  listsOptions: boolean;
  typeChanged: boolean;
};

/**
 * The column may have changed since the window opened, so a refusal can name
 * an option that has no place in it; the usual notice then says it all.
 */
const marksWholeRefusal = ({
  inUse,
  initial,
  listsOptions,
  typeChanged,
}: MarksWholeRefusalArgs) => {
  if (inUse.length === 0) {
    return false;
  }
  return listsOptions
    ? inUse.every(({ option }) => initial.some(({ value }) => value === option))
    : typeChanged;
};

/**
 * Leads through what a refused save has to keep: first to the first of it,
 * after each restored one to the next, and at the end to saving again.
 */
const useRefusalFocus = (refusal: Error | null) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const [restoredCount, setRestoredCount] = useState(0);
  const findNext = () =>
    contentRef.current?.querySelector<HTMLElement>("[data-in-use]");
  useExternalSyncEffect(() => {
    if (refusal) {
      findNext()?.focus();
    }
  }, [refusal]);
  useExternalSyncEffect(() => {
    if (restoredCount > 0) {
      (findNext() ?? saveRef.current)?.focus();
    }
  }, [restoredCount]);
  return {
    contentRef,
    saveRef,
    onRestored: () => setRestoredCount((count) => count + 1),
  };
};

type FormatNoteProps = {
  typeChanged: boolean;
  /** The options a refused save has to keep; none before a refusal. */
  inUse: readonly OptionInUse[];
  /** Whether the new format still has options, each then says so itself. */
  listsOptions: boolean;
  onRestore: () => void;
};

const FormatNote = ({
  typeChanged,
  inUse,
  listsOptions,
  onRestore,
}: FormatNoteProps) => {
  const t = useTranslations();
  const noteId = useId();
  if (!typeChanged) {
    return null;
  }
  if (listsOptions || inUse.length === 0) {
    return <TypeChangeWarning />;
  }
  return (
    <RefusalNote
      id={noteId}
      message={t("workspaces.properties.formatInUse", optionsInUseNames(inUse))}
    >
      <Button
        aria-describedby={noteId}
        data-in-use
        onClick={onRestore}
        size="xs"
        variant="outline"
      >
        {t("workspaces.properties.formatInUseRestore")}
      </Button>
    </RefusalNote>
  );
};

const getPropertyDependencyState = ({
  classifier,
  editingTool,
  effectiveSelectedFileIds,
  fileProperties,
  initialDependencyConditions,
  initialScopeDocType,
  scopeDocType,
  textareaMentions,
}: {
  classifier: ReturnType<typeof resolveDocumentTypeClassifier>;
  editingTool: WorkspaceProperty["tool"] | undefined;
  effectiveSelectedFileIds: string[];
  fileProperties: WorkspaceProperty[];
  initialDependencyConditions: Map<string, PropertyDependency["condition"]>;
  initialScopeDocType: string | null;
  scopeDocType: string | null;
  textareaMentions: string[];
}) => {
  const dependencyIds = [
    ...new Set([...effectiveSelectedFileIds, ...textareaMentions]),
  ];
  const dependencies: PropertyDependency[] = [];
  for (const id of dependencyIds) {
    const isScopeGate =
      id === classifier?.id &&
      !(scopeDocType === null && initialScopeDocType === null);
    if (isScopeGate) {
      continue;
    }
    dependencies.push({
      dependsOnPropertyId: toSafeId<"property">(id),
      condition: initialDependencyConditions.get(id) ?? null,
    });
  }
  if (classifier && scopeDocType !== null) {
    dependencies.push(buildDocTypeGate(classifier.id, scopeDocType));
  }
  const dependencyCap = Math.max(
    PROPERTY_DEPENDENCIES_PER_PROPERTY_MAX,
    editingTool?.type === "ai-model" ? editingTool.dependencies.length : 0,
  );
  return {
    availableFileToAdd: fileProperties.filter(
      (property) => !effectiveSelectedFileIds.includes(property.id),
    ),
    canAddDependency: dependencies.length < dependencyCap,
    dependencies,
    dependencyCap,
    dependencyIds,
    overDependencyCap: dependencies.length > dependencyCap,
  };
};

const getEffectiveFallback = ({
  fallback,
  needsOptions,
  options,
}: {
  fallback: string | null;
  needsOptions: boolean;
  options: SelectPropertyOption[];
}) =>
  fallback !== null &&
  needsOptions &&
  options.some((option) => option.value === fallback)
    ? fallback
    : null;

type ComposerCardProps = {
  workspaceId: string;
  propertyId?: string;
  propertyName: string;
  promptField: PropertyPromptFieldHandle;
  onMentionsChange: (mentions: string[]) => void;
  editorReady: (editor: Editor) => void;
  onSubmit: () => void;
  contentType: PropertyComposerContentType;
  onContentTypeChange: (next: PropertyComposerContentType) => void;
  offerMoney: boolean;
  fileChips: FileChip[];
  onRemoveFile: (id: string) => void;
  availableFiles?: FileChip[];
  addFile?: (id: string) => void;
  onAutoPrompt: (instruction: string) => void;
  autoPromptDisabled: boolean;
  autoPromptPending: boolean;
  formatNote: ReactNode;
};

const ComposerCard = ({
  workspaceId,
  propertyId,
  propertyName,
  promptField,
  onMentionsChange,
  editorReady,
  onSubmit,
  contentType,
  onContentTypeChange,
  offerMoney,
  fileChips,
  onRemoveFile,
  availableFiles,
  addFile,
  onAutoPrompt,
  autoPromptDisabled,
  autoPromptPending,
  formatNote,
}: ComposerCardProps) => {
  const t = useTranslations();
  const chipDefs = usePropertyComposerChipDefinitions(offerMoney);

  return (
    <div className={COMPOSER_CARD_CLASS}>
      <ReadingFromRow
        fileChips={fileChips}
        onRemoveFile={onRemoveFile}
        {...(addFile !== undefined && availableFiles !== undefined
          ? { addFile, availableFiles }
          : {})}
      />

      <PropertyPromptInput
        // The composer keeps the prompt empty on first render so the
        // user can focus the name input without the editor seeding
        // "Najdi informace…" and stealing focus. The Auto-prompt button
        // covers the seeding flow on demand.
        autoPopulateOnEmpty={false}
        field={promptField}
        onEditorReady={editorReady}
        onMentionsChange={onMentionsChange}
        onSubmit={onSubmit}
        aiEditAction={{
          disabled: autoPromptDisabled,
          disabledReason: t("workspaces.properties.enterColumnName"),
          isPending: autoPromptPending,
          label: t("ai.editWithAI"),
          onClick: onAutoPrompt,
        }}
        placeholder={t("workspaces.properties.extractionPlaceholder")}
        propertyId={propertyId ?? ""}
        propertyName={propertyName}
        variant="minimal"
        workspaceId={workspaceId}
      />

      <TypeChipsRow
        action={{ capability: "ai", actionKind: "workflow.start" }}
        chipDefs={chipDefs}
        contentType={contentType}
        onContentTypeChange={onContentTypeChange}
        note={formatNote}
        showSeparator
      />
    </div>
  );
};

// Sentinel for the "every document type" (ungated) choice; a Select value can't
// be null, so it stands in for it and maps back to null on change.
const SCOPE_ALL_VALUE = "__all__";

type DocumentTypeScopeRowProps = {
  classifierName: string;
  options: SelectPropertyOption[];
  value: string | null;
  onChange: (value: string | null) => void;
};

/**
 * Scopes an AI column to one Document-Type subtable (or all). Picking a type
 * gates the column so it only runs for — and only shows under — that document
 * type; "All" leaves it running for every type.
 */
const DocumentTypeScopeRow = ({
  classifierName,
  options,
  value,
  onChange,
}: DocumentTypeScopeRowProps) => {
  const t = useTranslations();
  return (
    <div className="flex items-center gap-2 px-1">
      <RouteIcon className="text-muted-foreground size-4 shrink-0" />
      <span className="text-muted-foreground shrink-0 text-sm">
        {classifierName}
      </span>
      <Select
        onValueChange={(next) =>
          onChange(next === null || next === SCOPE_ALL_VALUE ? null : next)
        }
        value={value ?? SCOPE_ALL_VALUE}
      >
        <SelectTrigger
          aria-label={classifierName}
          className="h-7 min-h-0 w-auto min-w-40"
          size="sm"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={SCOPE_ALL_VALUE}>{t("common.all")}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.value}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
};

type ManualTypeRowProps = {
  contentType: PropertyComposerContentType;
  offerMoney: boolean;
  onContentTypeChange: (next: PropertyComposerContentType) => void;
  formatNote: ReactNode;
};

const ManualTypeRow = ({
  contentType,
  offerMoney,
  onContentTypeChange,
  formatNote,
}: ManualTypeRowProps) => {
  const chipDefs = usePropertyComposerChipDefinitions(offerMoney);
  return (
    <div className={cn(COMPOSER_CARD_CLASS, "gap-2")}>
      <TypeChipsRow
        action={{ capability: null }}
        chipDefs={chipDefs}
        contentType={contentType}
        note={formatNote}
        onContentTypeChange={onContentTypeChange}
      />
    </div>
  );
};
