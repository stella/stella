import { useState } from "react";
import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { InlineEdit } from "@/components/inline-edit";

type EntryNameEditorProps = Pick<
  ComponentProps<typeof InlineEdit>,
  "className" | "suffix"
> & {
  name: string;
  /** Called however the edit ends, before `onRename`. */
  onClose: () => void;
  /** Receives the new name, without outer spaces, when the person typed one. */
  onRename: (name: string) => void;
};

/**
 * The name field of the entry being edited. It mounts with that entry's name,
 * so whatever marks an entry as edited needs to set no text. Text nobody
 * changed is no new name, even if the entry was renamed elsewhere meanwhile.
 */
export const EntryNameEditor = ({
  className,
  name,
  onClose,
  onRename,
  suffix,
}: EntryNameEditorProps) => {
  const t = useTranslations();
  const [openedWith] = useState(name);
  const [draft, setDraft] = useState(name);
  return (
    <InlineEdit
      className={className}
      inputAriaLabel={t("common.name")}
      onCancel={onClose}
      onChange={setDraft}
      onCommit={() => {
        onClose();
        const typed = draft.trim();
        if (typed !== "" && typed !== openedWith.trim()) {
          onRename(typed);
        }
      }}
      suffix={suffix}
      value={draft}
    />
  );
};

/** A file rename edits only the stem and keeps the original extension. */
export const FileNameEditor = ({
  name,
  onRename,
  ...props
}: Omit<EntryNameEditorProps, "suffix">) => {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  return (
    <EntryNameEditor
      {...props}
      name={dot > 0 ? name.slice(0, dot) : name}
      onRename={(value) => onRename(value + extension)}
      suffix={
        extension ? (
          <span className="text-muted-foreground text-sm">{extension}</span>
        ) : undefined
      }
    />
  );
};
