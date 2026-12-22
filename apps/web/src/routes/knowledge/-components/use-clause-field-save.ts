import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { createSerializedSaver } from "@/components/inspector/skill-history/serialized-save";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";

type UseClauseFieldSaveOptions = {
  /** Current server value. DetailContent remounts for each clause. */
  value: string | null;
  /** Persists the normalized value; a refusal rejects. */
  persist: (next: string | null) => Promise<unknown>;
};

type FieldDraft = {
  text: string;
  /** Whether the text is the person's own, not yet stored. */
  status: "saved" | "edited";
};

const normalizeFieldText = (text: string) => text.trim() || null;

/**
 * One clause field's text and its saves. Each field serializes its own blur
 * and debounced writes: a later input can undo an in-flight write even when
 * it matches the last query result. A refreshed server value replaces the
 * text only once the text is stored, so it never takes over what the person
 * is typing, and a field left alone never writes an older value back.
 */
export const useClauseFieldSave = ({
  value,
  persist,
}: UseClauseFieldSaveOptions) => {
  const t = useTranslations();
  const [draft, setDraft] = useState<FieldDraft>({
    text: value ?? "",
    status: "saved",
  });
  const [delivered, setDelivered] = useState(value);
  if (delivered !== value) {
    setDelivered(value);
    if (draft.status === "saved" && normalizeFieldText(draft.text) !== value) {
      setDraft({ text: value ?? "", status: "saved" });
    }
  }

  const acknowledged = useRef<string | null | undefined>(value);
  // A fresh server delivery supersedes our prior acknowledgement, even
  // when another writer restores an earlier value.
  useExternalSyncEffect(() => {
    acknowledged.current = value;
  }, [value]);

  const settle = (stored: string | null) => {
    setDraft((current) =>
      normalizeFieldText(current.text) === stored
        ? { text: current.text, status: "saved" }
        : current,
    );
  };

  const write = useLatestCallback(async (_key: string, next: string | null) => {
    if (next === acknowledged.current) {
      settle(next);
      return;
    }

    // A lost response leaves the server value unknown. Keep the local text
    // and send the next intent even when it restores the original value.
    acknowledged.current = undefined;
    const result = await Result.tryPromise(async () => await persist(next));
    if (Result.isError(result)) {
      notifyUserError(result.error.cause, t("clauses.saveFailed"), {
        description: userErrorFromThrown(
          result.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    acknowledged.current = next;
    settle(next);
  });

  const [{ save: enqueue }] = useState(() => createSerializedSaver(write));
  return {
    text: draft.text,
    change: (text: string) => setDraft({ text, status: "edited" }),
    save: (text: string) => enqueue("field", normalizeFieldText(text)),
  };
};
