import { Fragment, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlusIcon, SplitIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  Popover,
  PopoverClose,
  PopoverPopup,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { contentDir } from "@stll/ui/use-content-dir";
import { cn } from "@stll/ui/utils";

import { RefusalNote } from "@/components/workspaces/properties/composer-primitives";
import {
  hasOptionSeparator,
  splitOptionValues,
} from "@/components/workspaces/properties/inline-option-editor.logic";
import type { MissingOption } from "@/components/workspaces/properties/inline-option-editor.logic";
import { SelectFallback } from "@/components/workspaces/properties/select-fallback";
import { SelectColorIcon } from "@/components/workspaces/properties/shared";
import {
  optionColorOf,
  optionColors,
  paletteColorAt,
  resolveOptionColor,
} from "@/components/workspaces/property-utils";
import type { PropertyOptionColor } from "@/lib/api-contract";
import { columnsUsingOption } from "@/lib/errors/api";
import type { SelectPropertyOption } from "@/lib/types";

const NONE_MISSING: readonly MissingOption[] = [];

type InlineOptionEditorProps = {
  options: SelectPropertyOption[];
  /** Several at once: a pasted list lands in one update, never one per option. */
  pushOptions: (options: SelectPropertyOption[]) => void;
  removeOptionAt: (index: number) => void;
  replaceOptionAt: (index: number, option: SelectPropertyOption) => void;
  fallback: string | null;
  /**
   * Omitted where the column has no fallback to offer: a case-law question
   * column never substitutes a default, because a decision not settling the
   * question is itself the answer.
   */
  onFallbackChange?: ((next: string | null) => void) | undefined;
  /** The options a refused save has to keep, each marked in its place. */
  missing?: readonly MissingOption[];
  /** Gives a renamed option its name back, or a removed one its place. */
  onRestore?: (entry: MissingOption) => void;
};

export const InlineOptionEditor = ({
  options,
  pushOptions,
  removeOptionAt,
  replaceOptionAt,
  fallback,
  onFallbackChange,
  missing = NONE_MISSING,
  onRestore,
}: InlineOptionEditorProps) => {
  const t = useTranslations();
  const [draft, setDraft] = useState("");
  const editorId = useId();
  const nextRowId = useRef(options.length);
  const [rowIds, setRowIds] = useState(() =>
    options.map((_, index) => `${editorId}-${index}`),
  );

  const allocateRowId = () => {
    const rowId = `${editorId}-${nextRowId.current}`;
    nextRowId.current += 1;
    return rowId;
  };

  const addValues = (text: string) => {
    const values = splitOptionValues({
      text,
      existing: options.map((option) => option.value),
    });
    if (values.length === 0) {
      setDraft("");
      return;
    }
    const addedRowIds = values.map(() => allocateRowId());
    setRowIds((current) => [...current, ...addedRowIds]);
    pushOptions(
      values.map((value, index) => ({
        value,
        color: paletteColorAt(options.length + index),
      })),
    );
    setDraft("");
  };

  /** Enter keeps the draft as one option; splitting is offered, never assumed. */
  const addFromDraft = () => {
    const value = draft.trim();
    if (value.length === 0) {
      return;
    }
    if (options.some((option) => option.value === value)) {
      setDraft("");
      return;
    }
    const rowId = allocateRowId();
    setRowIds((current) => [...current, rowId]);
    pushOptions([{ value, color: paletteColorAt(options.length) }]);
    setDraft("");
  };

  const suggestedSplit = hasOptionSeparator(draft)
    ? splitOptionValues({
        text: draft,
        existing: options.map((option) => option.value),
      })
    : [];

  const renameAt = (index: number, value: string) => {
    const existing = options[index];
    if (!existing || existing.value === value) {
      return;
    }
    replaceOptionAt(index, { ...existing, value });
  };

  const removeAt = (index: number) => {
    setRowIds((current) => current.filter((_, rowIndex) => rowIndex !== index));
    removeOptionAt(index);
  };

  const restoreRemoved = (entry: MissingOption) => {
    const rowId = allocateRowId();
    setRowIds((current) => current.toSpliced(entry.index, 0, rowId));
    onRestore?.(entry);
  };

  const removedBefore = (index: number) =>
    missing.flatMap((entry) =>
      entry.type === "removed" && entry.index === index
        ? [
            <RemovedOptionRow
              columns={entry.columns}
              key={`removed-${entry.option.value}`}
              onRestore={() => restoreRemoved(entry)}
              option={entry.option}
            />,
          ]
        : [],
    );

  return (
    <div className="bg-muted flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex items-center gap-1.5">
        <span className="text-muted-foreground text-2xs font-medium">
          {t("workspaces.properties.optionsLabel")}
        </span>
      </div>

      {(options.length > 0 || missing.length > 0) && (
        <ul className="flex flex-col gap-1">
          {options.map((option, index) => {
            const rowId = rowIds.at(index);
            if (!rowId) {
              return panic("Missing inline option editor row identity");
            }

            const renamed = missing.find(
              (entry) => entry.type === "renamed" && entry.index === index,
            );

            return (
              <Fragment key={rowId}>
                {removedBefore(index)}
                <OptionRow
                  onPickColor={(color) =>
                    replaceOptionAt(index, { ...option, color })
                  }
                  onRemove={() => removeAt(index)}
                  onRename={(next) => renameAt(index, next)}
                  onRestoreName={() => {
                    if (renamed) {
                      onRestore?.(renamed);
                    }
                  }}
                  option={option}
                  renamedFrom={renamed}
                />
              </Fragment>
            );
          })}
          {removedBefore(options.length)}
        </ul>
      )}

      <div className="hover:bg-muted-subtle flex items-center gap-1.5 rounded-md border border-dashed py-1 ps-1 pe-1.5 text-sm">
        <Button
          aria-label={t("workspaces.properties.addOption")}
          className="text-foreground-label size-6 shrink-0"
          onClick={addFromDraft}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <PlusIcon className="size-3" />
        </Button>
        <Input
          aria-label={t("workspaces.properties.addOption")}
          className="flex-1"
          dir={contentDir(draft)}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addFromDraft();
            }
          }}
          placeholder={t("workspaces.properties.addOption")}
          inline
          value={draft}
        />
      </div>

      {suggestedSplit.length > 1 && (
        <Button
          className="self-start"
          onClick={() => addValues(draft)}
          size="sm"
          type="button"
          variant="outline"
        >
          <SplitIcon className="size-3.5" />
          {t("workspaces.properties.splitOptions", {
            count: suggestedSplit.length,
          })}
        </Button>
      )}

      {options.length > 0 && onFallbackChange !== undefined && (
        <SelectFallback
          onValueChange={onFallbackChange}
          options={options}
          value={fallback}
        />
      )}
    </div>
  );
};

type OptionInUseNoteProps = {
  id: string;
  columns: readonly string[];
  children: ReactNode;
};

const OptionInUseNote = ({ id, columns, children }: OptionInUseNoteProps) => {
  const t = useTranslations();
  return (
    <div className="w-full ps-1">
      <RefusalNote
        id={id}
        message={t(
          "workspaces.properties.optionInUse",
          columnsUsingOption(columns),
        )}
      >
        {children}
      </RefusalNote>
    </div>
  );
};

type RemovedOptionRowProps = {
  option: SelectPropertyOption;
  columns: readonly string[];
  onRestore: () => void;
};

const RemovedOptionRow = ({
  option,
  columns,
  onRestore,
}: RemovedOptionRowProps) => {
  const t = useTranslations();
  const nameId = useId();
  const noteId = useId();
  return (
    <li className="bg-card border-destructive/36 flex flex-wrap items-center gap-2 rounded-md border py-1 ps-1 pe-1.5 text-sm">
      <span className="flex size-8 shrink-0 items-center justify-center sm:size-7">
        <span
          className="size-4 rounded-sm"
          style={{ backgroundColor: resolveOptionColor(option.color).color }}
        />
      </span>
      <TruncatedText
        className="text-muted-foreground me-7 min-w-0 flex-1"
        id={nameId}
      >
        {option.value}
      </TruncatedText>
      <OptionInUseNote columns={columns} id={noteId}>
        <Button
          aria-describedby={`${nameId} ${noteId}`}
          data-in-use
          onClick={onRestore}
          size="xs"
          type="button"
          variant="outline"
        >
          {t("workspaces.properties.optionInUseRestore")}
        </Button>
      </OptionInUseNote>
    </li>
  );
};

type OptionRowProps = {
  option: SelectPropertyOption;
  onPickColor: (color: PropertyOptionColor) => void;
  onRemove: () => void;
  onRename: (next: string) => void;
  onRestoreName: () => void;
  /** Set while the option has to keep the name it had. */
  renamedFrom: MissingOption | undefined;
};

const OptionRow = ({
  option,
  onPickColor,
  onRemove,
  onRename,
  onRestoreName,
  renamedFrom,
}: OptionRowProps) => {
  const t = useTranslations();
  const noteId = useId();
  const [draft, setDraft] = useState(option.value);
  const selectedColor = optionColorOf(option.color);

  return (
    <li
      className={cn(
        "bg-card group flex flex-wrap items-center gap-2 rounded-md border py-1 ps-1 pe-1.5 text-sm",
        renamedFrom && "border-destructive/36",
      )}
    >
      <Popover modal>
        <PopoverTrigger
          aria-label={t("workspaces.properties.selectColor")}
          render={<Button size="icon-sm" type="button" variant="ghost" />}
        >
          <span
            className="size-4 rounded-sm"
            style={{ backgroundColor: resolveOptionColor(option.color).color }}
          />
        </PopoverTrigger>
        <PopoverPopup padding="xs" side="top">
          <div className="grid grid-cols-9 gap-0.5">
            {optionColors.map((color) => (
              <PopoverClose
                key={color}
                render={
                  <Button
                    data-pressed={color === selectedColor ? true : undefined}
                    onClick={() => {
                      if (color !== option.color) {
                        onPickColor(color);
                      }
                    }}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  />
                }
              >
                <SelectColorIcon color={color} />
              </PopoverClose>
            ))}
          </div>
        </PopoverPopup>
      </Popover>
      <Input
        aria-label={t("workspaces.properties.optionsLabel")}
        className="min-w-0 flex-1"
        dir={contentDir(draft)}
        {...(renamedFrom && {
          "aria-describedby": noteId,
          "aria-invalid": true,
          "data-in-use": true,
        })}
        onBlur={() => onRename(draft.trim())}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onRename(draft.trim());
            e.currentTarget.blur();
          }
        }}
        inline
        value={draft}
      />
      <Button
        aria-label={t("common.remove")}
        className="text-foreground-placeholder size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        onClick={onRemove}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <XIcon className="size-3" />
      </Button>
      {renamedFrom?.type === "renamed" && (
        <OptionInUseNote columns={renamedFrom.columns} id={noteId}>
          <Button
            aria-describedby={noteId}
            onClick={() => {
              setDraft(renamedFrom.name);
              onRestoreName();
            }}
            size="xs"
            type="button"
            variant="outline"
          >
            {t("workspaces.properties.optionInUseRestoreName")}
          </Button>
        </OptionInUseNote>
      )}
    </li>
  );
};
