import { useRef } from "react";

import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import { useMountEffect } from "@stll/ui/effects";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { Textarea } from "@stll/ui/textarea";

import { InspectorTitle } from "@/components/inspector/inspector-title";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

/** How close to the limit the name starts showing its length. */
const LENGTH_COUNTER_MARGIN = 25;

type TaskNameFieldProps = {
  /** A new task opens with its name ready to type. */
  autoEdit: boolean;
  name: string;
  updatedAt: string;
  onRename: (
    name: string,
    showError: (message: string) => boolean,
    expectedUpdatedAt: string,
  ) => void;
};

const selectTitle = (field: HTMLTextAreaElement | null) => {
  field?.focus();
  field?.select();
};

export const TaskNameField = ({
  autoEdit,
  updatedAt,
  name,
  onRename,
}: TaskNameFieldProps) => {
  const t = useTranslations();
  const opened = useRef(updatedAt);
  const placeholder = useTaskDisplayName("").label;
  const format = useFormatter();
  const rename = useInlineRename({
    initial: name,
    validate: () => null,
    onCommit: (nextName, { setError }) =>
      onRename(nextName, setError, opened.current),
  });
  useMountEffect(() => {
    if (autoEdit) {
      rename.startEditing("");
    }
  });

  if (rename.state.mode === "view") {
    return (
      <InspectorTitle
        isEmpty={name === ""}
        wrap
        onEdit={() => {
          opened.current = updatedAt;
          rename.startEditing();
        }}
      >
        <TaskName name={name} />
      </InspectorTitle>
    );
  }

  const { draft, error } = rename.state;
  const commit = () => detached(rename.commit(), "task-name-field.rename");
  return (
    // Inline fields extend one unit before the text and include both insets.
    <span
      className="-me-2 grid min-w-0 text-base font-medium"
      data-slot="inline-rename-area"
    >
      <Textarea
        inline
        rows={1}
        ref={selectTitle}
        enterKeyHint="done"
        aria-label={t("common.name")}
        aria-invalid={error !== undefined}
        maxLength={ENTITY_NAME_MAX_LENGTH}
        onBlur={commit}
        onChange={(event) =>
          rename.setDraft(
            event.currentTarget.value.replace(/[\r\n\u2028\u2029]+/gu, " "),
          )
        }
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) {
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            rename.cancel();
          }
        }}
        placeholder={placeholder}
        value={draft}
      />
      {draft.length >= ENTITY_NAME_MAX_LENGTH - LENGTH_COUNTER_MARGIN && (
        <span className="text-muted-foreground block text-xs font-normal tabular-nums">
          {format.number(draft.length)}/{format.number(ENTITY_NAME_MAX_LENGTH)}
        </span>
      )}
      {error !== undefined && (
        <span
          className="text-destructive block text-xs font-normal"
          role="alert"
        >
          {error}
        </span>
      )}
    </span>
  );
};
