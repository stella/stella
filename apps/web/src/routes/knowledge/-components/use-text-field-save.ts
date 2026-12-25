import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useLatestCallback } from "@stll/ui/effects";

import { duringPageWork } from "@/lib/account/page-work";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type {
  FieldSave,
  FieldSaveTarget,
} from "@/routes/knowledge/-components/use-last-field-save";
import { useLastFieldSave } from "@/routes/knowledge/-components/use-last-field-save";

type UseTextFieldSaveOptions = FieldSaveTarget & {
  /** Current server value. The caller remounts for each item. */
  value: string | null;
  /** Submits the normalized value in the target's scope; a refusal rejects. */
  persist: (next: string | null) => Promise<unknown>;
  /** Title of the message for a refused save. */
  failureTitle: string;
};

type FieldDraft = {
  text: string;
  /** Whether the text is the person's own, not yet stored. */
  status: "saved" | "edited";
};

/** What the server holds as far as this field knows; `undefined` when a lost
 *  answer or an earlier visit leaves it unknown. */
type Baseline = {
  known: string | null | undefined;
  /** The settled save this server value came after. */
  after: number | null;
};

const normalizeFieldText = (text: string) => text.trim() || null;

const initialDraft = (
  value: string | null,
  last: FieldSave | null,
): FieldDraft => {
  const unstored =
    last?.status === "pending" ||
    (last?.status === "refused" && last.origin === "inline-field");
  return last !== null && unstored
    ? { text: last.value ?? "", status: "edited" }
    : { text: value ?? "", status: "saved" };
};

/**
 * One text field's draft and its saves. The saves and the last submitted text
 * belong to the item, not to this mounted field: a field opened again shows
 * the text still on its way and compares the next edit with it. A refreshed
 * server value replaces the text only once the text is stored, so it never
 * takes over what the person is typing, and a field left alone never writes
 * an older value back.
 */
export const useTextFieldSave = ({
  value,
  field,
  scopeId,
  persist,
  failureTitle,
}: UseTextFieldSaveOptions) => {
  const t = useTranslations();
  const { last, readLast } = useLastFieldSave({ scopeId, field });

  const [draft, setDraft] = useState(() => initialDraft(value, last));
  // An earlier visit's save is stored, yet this value may predate it.
  const [baseline, setBaseline] = useState<Baseline>(() =>
    last?.status === "stored"
      ? { known: last.value === value ? value : undefined, after: last.id }
      : { known: value, after: null },
  );

  const [delivered, setDelivered] = useState(value);
  if (delivered !== value) {
    setDelivered(value);
    // A fresh server delivery supersedes every settled save, even when
    // another writer restores an earlier value.
    setBaseline({
      known: value,
      after:
        last !== null && last.status !== "pending" ? last.id : baseline.after,
    });
    if (normalizeFieldText(draft.text) === value) {
      if (last?.status !== "pending") {
        setDraft({ text: draft.text, status: "saved" });
      }
    } else if (draft.status === "saved") {
      setDraft({ text: value ?? "", status: "saved" });
    }
  }

  const storedId = last?.status === "stored" ? last.id : null;
  const [seenStoredId, setSeenStoredId] = useState(storedId);
  if (seenStoredId !== storedId) {
    setSeenStoredId(storedId);
    if (last !== null && normalizeFieldText(draft.text) === last.value) {
      setDraft({ text: draft.text, status: "saved" });
    }
  }

  const readKnown = () => {
    const current = readLast();
    if (current === null || current.id === baseline.after) {
      return baseline.known;
    }
    // A refused or lost save leaves the server value unknown: the next
    // intent is sent even when it restores the original value.
    return current.status === "refused" ? undefined : current.value;
  };

  // Text that matches what the server holds is not a draft: nothing is left
  // to store. A save on its way can still be refused, so its text stays one.
  const change = (text: string) => {
    const unchanged =
      readLast()?.status !== "pending" &&
      normalizeFieldText(text) === readKnown();
    setDraft({ text, status: unchanged ? "saved" : "edited" });
  };

  /** Resolves `false` when the text was refused, after telling the person. */
  const submit = useLatestCallback(async (text: string): Promise<boolean> => {
    const next = normalizeFieldText(text);
    const untouched =
      draft.status === "saved" && next === normalizeFieldText(draft.text);
    if (untouched || next === readKnown()) {
      return true;
    }
    const result = await Result.tryPromise(async () => await persist(next));
    if (Result.isError(result)) {
      notifyUserError(result.error.cause, failureTitle, {
        description: userErrorFromThrown(
          result.error,
          t("common.unexpectedError"),
        ),
      });
    }
    return Result.isOk(result);
  });
  const save = (text: string) => {
    detached(
      duringPageWork("write", async () => await submit(text), {
        isDone: (stored) => stored,
      }),
      "knowledge.text-field-save",
    );
  };

  return {
    text: draft.text,
    change,
    save,
    submit,
  };
};
