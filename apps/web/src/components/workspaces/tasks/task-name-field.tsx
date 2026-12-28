import { useRef } from "react";

import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import { useMountEffect } from "@stll/ui/effects";
import { InlineRenameInput } from "@stll/ui/inline-rename";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";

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
  return (
    <span className="block min-w-0 text-base font-semibold">
      <InlineRenameInput
        aria-label={t("common.name")}
        aria-invalid={error !== undefined}
        maxLength={ENTITY_NAME_MAX_LENGTH}
        onCancel={rename.cancel}
        onCommit={() => detached(rename.commit(), "task-name-field.rename")}
        onValueChange={rename.setDraft}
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
