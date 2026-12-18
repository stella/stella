import { useRef, useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";

import { createSerializedSaver } from "@/components/inspector/skill-history/serialized-save";
import { toAPIError, type ToAPIErrorProps } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";

// API client response shape the persist call returns; only the error branch
// is read here, so the success payload stays `unknown`.
type ClausePersistResponse = {
  data: unknown;
  error: ToAPIErrorProps | null;
};

type UseClauseFieldSaveOptions = {
  /** Current server value. DetailContent remounts for each clause. */
  value: string | null;
  /**
   * Persists the normalized value and returns the API client response. The typed
   * `api.clauses(...).post(...)` call stays at the call site so inference and
   * the per-field payload key stay explicit.
   */
  persist: (next: string | null) => Promise<ClausePersistResponse>;
  onRefresh: () => void;
};

/** Each field serializes its own blur and debounced writes. A later input
 * can undo an in-flight write even when it matches the last query result. */
export const useClauseFieldSave = ({
  value,
  persist,
  onRefresh,
}: UseClauseFieldSaveOptions) => {
  const t = useTranslations();
  const acknowledged = useRef<
    { saved: string | null; observed: string | null } | undefined
  >({
    saved: value,
    observed: value,
  });

  const write = useLatestCallback(async (_key: string, next: string | null) => {
    const last = acknowledged.current;
    // A refetch may still report the value from before the write. A
    // different value invalidates the acknowledgement for this field.
    if (
      last &&
      last.saved === next &&
      (value === last.observed || value === last.saved)
    ) {
      return;
    }

    // A lost response leaves the server value unknown. Keep the local text
    // and send the next intent even when it restores the original value.
    acknowledged.current = undefined;
    const result = await Result.tryPromise(async () => await persist(next));
    if (Result.isError(result)) {
      notifyUserError(result.error, t("clauses.saveFailed"), {
        description: t("common.unexpectedError"),
      });
      return;
    }
    const { error } = result.value;
    if (error) {
      notifyUserError(toAPIError(error), t("clauses.saveFailed"), {
        description: userErrorMessage(error, t("common.unexpectedError")),
      });
      return;
    }

    acknowledged.current = { saved: next, observed: value };
    onRefresh();
  });

  const [enqueue] = useState(() => createSerializedSaver(write));
  return (rawText: string) => enqueue("field", rawText.trim() || null);
};
