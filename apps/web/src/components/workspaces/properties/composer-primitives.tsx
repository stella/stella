import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  AlertTriangleIcon,
  AtSignIcon,
  BanknoteIcon,
  FileTextIcon,
  PlusIcon,
  XIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { ActionDescriptor } from "@/lib/organization/feature-access/action-capabilities.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import {
  contentTypeValueKind,
  CREATABLE_CONTENT_TYPES,
  VALUE_TYPE_META,
} from "@/lib/value-types";

export type CreatableContentType = (typeof CREATABLE_CONTENT_TYPES)[number];

/**
 * What the single-column composer offers: the shared kinds plus money. Money
 * stays out of `CREATABLE_CONTENT_TYPES` because the bulk composer shares that
 * list with case-law question columns, which do not answer in money.
 */
export type PropertyComposerContentType = CreatableContentType | "money";

/**
 * One chip: the value it stands for, and how it reads. Parameterised because
 * the same row names matter-property content types and, on the case-law
 * results table, the kind of answer a question column takes — one chip row so
 * the two surfaces cannot drift apart.
 */
export type ChipDefinition<TType extends string = CreatableContentType> = {
  type: TType;
  icon: LucideIcon;
  label: string;
};

// Icon + name come from the shared value-type registry so the property chips
// and the template field types stay visually identical for overlapping kinds.
export const useChipDefinitions = (): readonly ChipDefinition[] => {
  const t = useTranslations();
  return CREATABLE_CONTENT_TYPES.map((type) => {
    const meta = VALUE_TYPE_META[contentTypeValueKind(type)];
    return { type, icon: meta.icon, label: t(meta.labelKey) };
  });
};

export const usePropertyComposerChipDefinitions = (
  offerMoney: boolean,
): readonly ChipDefinition<PropertyComposerContentType>[] => {
  const t = useTranslations();
  const shared = useChipDefinitions();
  return offerMoney
    ? [
        ...shared,
        {
          type: "money",
          icon: BanknoteIcon,
          label: t("workspaces.properties.money"),
        },
      ]
    : shared;
};

export const COMPOSER_CARD_CLASS =
  "bg-card ring-foreground/6 flex flex-col gap-3 rounded-lg border border-[var(--input)] p-3 ring-4 shadow-sm";

export type ManualChipOption = {
  active: boolean;
  onClick: () => void;
  icon: LucideIcon;
  label: string;
};

type TypeChipsRowProps<TType extends string> = {
  chipDefs: readonly ChipDefinition<TType>[];
  contentType: TType;
  onContentTypeChange: (next: TType) => void;
  showSeparator?: boolean;
  /** What a changed format does, or why it cannot change. */
  note?: ReactNode;
  manualChip?: ManualChipOption;
  action: ActionDescriptor;
};

const CHIP_BASE_CLASS =
  "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium";
const CHIP_ACTIVE_CLASS =
  "bg-foreground text-background border-foreground shadow-xs/5";
const CHIP_IDLE_CLASS =
  "text-muted-foreground hover:text-foreground hover:bg-muted/64 border-border";

export const TypeChipsRow = <TType extends string>({
  chipDefs,
  contentType,
  onContentTypeChange,
  showSeparator = false,
  note,
  manualChip,
  action,
}: TypeChipsRowProps<TType>) => {
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-1.5">
      <div
        className={cn(
          "flex [scrollbar-width:none] items-center gap-1 overflow-x-auto",
          showSeparator && "border-t pt-2",
        )}
      >
        <span className="text-foreground-label text-2xs shrink-0 font-medium">
          {t("workspaces.properties.returnsLabel")}
        </span>
        {chipDefs.map(({ type, icon: Icon, label }) => {
          // Manual columns still have a content type — show it as
          // active so the user can see what value shape they'll be
          // typing into. Manual chip + content type chip light up
          // together; they're orthogonal axes (mode vs shape).
          const active = contentType === type;
          return (
            <CapabilityAction action={action} surface="control" key={type}>
              {(capabilityProps) => (
                <Button
                  className="shrink-0"
                  onClick={() => onContentTypeChange(type)}
                  variant="plain"
                  {...capabilityProps}
                >
                  <span
                    className={cn(
                      CHIP_BASE_CLASS,
                      active ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS,
                    )}
                  >
                    <Icon className="size-2.5" />
                    {label}
                  </span>
                </Button>
              )}
            </CapabilityAction>
          );
        })}
        {manualChip && (
          <>
            <span aria-hidden className="bg-border mx-1 h-3 w-px shrink-0" />
            <Button
              className="shrink-0"
              key="manual"
              onClick={manualChip.onClick}
              variant="plain"
            >
              <span
                className={cn(
                  CHIP_BASE_CLASS,
                  manualChip.active ? CHIP_ACTIVE_CLASS : CHIP_IDLE_CLASS,
                )}
              >
                <manualChip.icon className="size-2.5" />
                {manualChip.label}
              </span>
            </Button>
          </>
        )}
      </div>
      {note}
    </div>
  );
};

export const TypeChangeWarning = () => {
  const t = useTranslations();
  return (
    <p className="text-warning-foreground text-2xs inline-flex items-center gap-1.5">
      <AlertTriangleIcon className="size-3 shrink-0" />
      {t("workspaces.properties.typeChangeWarning")}
    </p>
  );
};

type RefusalNoteProps = {
  id: string;
  message: string;
  /** The one step that settles it. */
  children: ReactNode;
};

/** Why a refused save cannot stand, beside what it concerns. */
export const RefusalNote = ({ id, message, children }: RefusalNoteProps) => (
  <div className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1">
    <p className="text-destructive-foreground min-w-0 text-xs" id={id}>
      {message}
    </p>
    {children}
  </div>
);

export type FileChip = { id: string; name: string };

type ReadingFromRowProps = {
  fileChips: FileChip[];
  onRemoveFile: (id: string) => void;
  availableFiles?: FileChip[];
  addFile?: (id: string) => void;
};

export const ReadingFromRow = ({
  fileChips,
  onRemoveFile,
  availableFiles,
  addFile,
}: ReadingFromRowProps) => {
  const t = useTranslations();
  const canAdd =
    addFile !== undefined &&
    availableFiles !== undefined &&
    availableFiles.length > 0;

  return (
    <div className="text-muted-foreground text-2xs flex flex-wrap items-center gap-1.5">
      <span className="inline-flex items-center gap-1">
        <AtSignIcon className="size-2.5" />
        {t("workspaces.properties.readingFrom")}
      </span>
      {fileChips.map((chip) => (
        <ReadingChip
          key={chip.id}
          label={chip.name || t("common.documents")}
          onRemove={() => onRemoveFile(chip.id)}
        />
      ))}
      {canAdd && (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                className="text-foreground-label hover:text-foreground text-2xs gap-0.5 px-1"
                size="xs"
                type="button"
                variant="ghost"
              />
            }
          >
            <PlusIcon className="size-2.5" />
            {t("workspaces.properties.addReadingSource")}
          </PopoverTrigger>
          <PopoverPopup padding="xs">
            <div className="flex w-48 flex-col gap-0.5">
              {availableFiles.map((file) => (
                <PopoverClose
                  key={file.id}
                  render={
                    <Button
                      className="justify-start gap-2"
                      onClick={() => addFile(file.id)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    />
                  }
                >
                  <FileTextIcon className="text-muted-foreground size-3" />
                  <TruncatedText>{file.name}</TruncatedText>
                </PopoverClose>
              ))}
            </div>
          </PopoverPopup>
        </Popover>
      )}
    </div>
  );
};

type ReadingChipProps = {
  label: string;
  onRemove?: () => void;
};

const ReadingChip = ({ label, onRemove }: ReadingChipProps) => {
  const t = useTranslations();

  return (
    <span className="bg-muted/64 group text-2xs inline-flex h-6 items-center gap-1 rounded-md px-2">
      <FileTextIcon className="size-3" />
      {label}
      {onRemove && (
        <Button
          aria-label={t("common.remove")}
          className="group/act ms-0.5 -me-1 inline-flex size-3.5 items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          onClick={onRemove}
          tooltip={t("common.remove")}
          variant="plain"
        >
          <XIcon className="text-foreground-placeholder group-hover/act:text-foreground size-2.5" />
        </Button>
      )}
    </span>
  );
};
