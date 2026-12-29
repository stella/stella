import { useRef } from "react";

import { useTranslations } from "use-intl";

import { ENTITY_NAME_MAX_LENGTH } from "@stll/api-contract";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { TaskName, useTaskDisplayName } from "@stll/ui/task-name";
import { Textarea } from "@stll/ui/textarea";

import { InspectorTitle } from "@/components/inspector/inspector-title";
import {
  discardTabDraft,
  endSavedTabDraft,
  tabDraft,
  updateTabDraft,
  useTabDrafts,
} from "@/components/inspector/tab-drafts";
import type { NameDraft } from "@/components/inspector/tab-drafts";
import { useInlineRename } from "@/hooks/use-inline-rename";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

/** How close to the limit the name starts showing its length. */
const LENGTH_COUNTER_MARGIN = 25;

type TaskNameFieldProps = {
  /** A new task opens with its name ready to type. */
  autoEdit: boolean;
  /** The inspector tab that keeps an unsaved name. */
  tabId: string;
  name: string;
  updatedAt: string;
  /** Resolves with the reason the name was refused, or null once saved. */
  onRename: (name: string, expectedUpdatedAt: string) => Promise<string | null>;
};

export const TaskNameField = ({
  autoEdit,
  tabId,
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
    onCommit: async (text, { setError }) => {
      const sent: NameDraft = {
        status: "saving",
        text,
        updatedAt: opened.current,
      };
      updateTabDraft(tabId, { name: sent });
      const refusal = await onRename(text, sent.updatedAt);
      if (refusal === null) {
        endSavedTabDraft(tabId, { name: sent });
        return;
      }
      // A name typed since, or a closed tab, owes nothing to this answer.
      if (tabDraft(tabId)?.name === sent) {
        setError(refusal);
        updateTabDraft(tabId, { name: { ...sent, status: "typing" } });
      }
    },
  });
  const held = useTabDrafts((drafts) => drafts[tabId]?.name);
  // Words brought back with their tab wait there without taking the focus.
  const isBroughtBack = useRef(false);
  const selectTitle = useLatestCallback((field: HTMLTextAreaElement | null) => {
    if (field !== null && !isBroughtBack.current) {
      field.focus();
      field.select();
    }
    isBroughtBack.current = false;
  });
  const bringBack = useLatestCallback((draft: NameDraft) => {
    isBroughtBack.current = true;
    opened.current = draft.updatedAt;
    rename.startEditing();
    rename.setDraft(draft.text);
  });
  const isShown = rename.state.mode === "view";
  useExternalSyncEffect(() => {
    if (isShown && held?.status === "typing") {
      bringBack(held);
    }
  }, [bringBack, held, isShown]);
  useMountEffect(() => {
    if (autoEdit && held === undefined) {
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
  const endDraft = () => discardTabDraft(tabId, "name");
  const commit = () => {
    detached(rename.commit(), "task-name-field.rename");
    // Not sent, so it changes nothing.
    if (tabDraft(tabId)?.name?.status === "typing") {
      endDraft();
    }
  };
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
        onChange={(event) => {
          const text = event.currentTarget.value.replace(
            /[\r\n\u2028\u2029]+/gu,
            " ",
          );
          rename.setDraft(text);
          if (text === name) {
            endDraft();
          } else {
            updateTabDraft(tabId, {
              name: { status: "typing", text, updatedAt: opened.current },
            });
          }
        }}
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
            endDraft();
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
