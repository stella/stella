import { useRef, useState } from "react";

import { type QueryState, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import { createStore, useStore } from "zustand";

import { getCollator } from "@stll/collation";
import { withTimeout } from "@stll/concurrency/with-timeout";
import { memberHasPermissions, type PermissionInput } from "@stll/permissions";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { SAVE_ANSWER_WAIT_MS } from "@/hooks/open-work";
import { useTimedSave } from "@/hooks/use-timed-save";
import { holdUnsavedWork } from "@/hooks/use-unsaved-work";
import { duringPageWork } from "@/lib/account/page-work";
import { clientKeyedState } from "@/lib/account/query-client-state";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";

import type { FieldSaveTarget } from "./use-last-field-save";
import { useLastFieldSave } from "./use-last-field-save";

type FieldRead = Pick<
  QueryState<Record<string, unknown>, unknown>,
  "status" | "data" | "error"
>;
export type FieldRefresh = () => Promise<FieldRead | undefined>;

type UseTextFieldSaveOptions = FieldSaveTarget & {
  permissions: PermissionInput;
  value: string | null;
  updatedAt: string;
  persist: (
    next: string | null,
    revision?: string,
  ) => Promise<{ updatedAt: string }>;
  refresh: FieldRefresh;
  failureTitle: string;
};

type TextVersion = { text: string; revision: string };
type FieldDraft = TextVersion & {
  base: string | null;
  uncertain?: string | null;
};
type Field = {
  edit: number;
  draft: FieldDraft | null;
  accepted: TextVersion | null;
};
const recordAnswer = clientKeyedState(() =>
  createStore<{ field: string; revision: string } | null>(() => null),
);
const compareRevision = (left: string, right: string) =>
  getCollator("en-u-kn").compare(left, right);
const normalized = (text: string) => text.trim() || null;

// The visitor owns the hold. Switching tabs inside the editor changes neither
// the draft nor the question asked before leaving the session.
const fieldStore = clientKeyedState((visitor) => {
  const store = createStore<Field>(() => ({
    edit: 0,
    draft: null,
    accepted: null,
  }));
  let release: (() => void) | undefined;
  const unsubscribe = store.subscribe(({ draft }) => {
    if (draft) {
      release ??= holdUnsavedWork("knowledge-field");
    } else {
      release?.();
      release = undefined;
    }
  });
  visitor.addEventListener(
    "abort",
    () => {
      unsubscribe();
      release?.();
      store.setState({ draft: null, accepted: null });
    },
    { once: true },
  );
  return store;
});

const useFieldState = (options: UseTextFieldSaveOptions) => {
  const { scopeId, field, value, updatedAt } = options;
  const client = useQueryClient();
  const store = fieldStore(client, [scopeId, field]);
  const record = recordAnswer(client, [scopeId]);
  const answer = useStore(record);
  const { readLast } = useLastFieldSave({ scopeId, field });
  const pending = useLatestCallback(() => readLast()?.status === "pending");
  const delivered = useRef(value);
  useExternalSyncEffect(() => {
    const current = store.getState();
    const changed = delivered.current !== value;
    delivered.current = value;
    const kept = current.draft;
    const sibling =
      kept &&
      answer?.revision === updatedAt &&
      answer.field !== field &&
      kept.base === value &&
      kept.revision !== updatedAt;
    // A cached read can predate an answer that already advanced this field.
    if (
      current.accepted &&
      !changed &&
      !sibling &&
      // Revision components sort numerically, independent of the UI locale.
      compareRevision(current.accepted.revision, updatedAt) >= 0
    ) {
      return;
    }
    if (
      kept?.uncertain !== undefined &&
      compareRevision(updatedAt, kept.revision) <= 0
    ) {
      return;
    }
    const follows = kept && (sibling || kept.uncertain === value);
    const retained = follows
      ? { text: kept.text, base: value, revision: updatedAt }
      : kept;
    const matches =
      kept && normalized(kept.text) === value && !pending() ? kept : null;
    store.setState({
      accepted: {
        text:
          matches?.text ??
          (current.accepted && normalized(current.accepted.text) === value
            ? current.accepted.text
            : (value ?? "")),
        revision: updatedAt,
      },
      draft: matches ? null : retained,
    });
  }, [store, updatedAt, value, pending, answer, field]);

  return { client, store, record, pending };
};

export const useTextFieldSave = (options: UseTextFieldSaveOptions) => {
  const { client, store, record, pending } = useFieldState(options);
  const { field, value, updatedAt, persist, refresh, failureTitle } = options;
  const { draft, accepted } = useStore(store);
  const t = useTranslations();
  const [choosing, setChoosing] = useState(false);
  const change = (text: string) => {
    const current = store.getState();
    const base = current.accepted ?? { text: value ?? "", revision: updatedAt };
    const edit = current.edit + 1;
    const uncertain = current.draft?.uncertain;
    if (
      current.accepted &&
      uncertain === undefined &&
      !pending() &&
      normalized(text) === normalized(base.text)
    ) {
      store.setState({
        edit,
        draft: null,
        accepted: { text, revision: base.revision },
      });
      return;
    }
    store.setState({
      edit,
      draft: current.draft
        ? { ...current.draft, text }
        : { text, base: normalized(base.text), revision: base.revision },
    });
  };
  // A blur may outlive its view. Only a known current role can cancel it here.
  const editable = () => {
    const role = client.getQueryState(roleOptions.queryKey);
    return (
      role?.status !== "success" ||
      !role.data ||
      memberHasPermissions({
        role: role.data,
        billingAccess: false,
        permissions: options.permissions,
      })
    );
  };
  const siblingAfter = (revision: string) => {
    const last = record.getState();
    return last &&
      last.field !== field &&
      compareRevision(last.revision, revision) > 0
      ? last
      : null;
  };
  const submit = useLatestCallback(async (choice?: TextVersion) => {
    const current = store.getState();
    const writing = current.draft;
    if (!writing) {
      return true;
    }
    const base = current.accepted;
    if (
      !choice &&
      (choosing || writing.revision !== (base?.revision ?? updatedAt))
    ) {
      return false;
    }
    const next = normalized(writing.text);
    // An ordinary queued edit follows this editor's preceding write. An
    // explicit choice always names exactly the version the person saw.
    const last = siblingAfter(writing.revision);
    let expected = choice?.revision;
    if (!choice && last) {
      const deadline = {
        label: "Refreshing field revision",
        timeoutMs: SAVE_ANSWER_WAIT_MS,
      };
      const read = await Result.tryPromise(
        async () => await withTimeout(async () => await refresh(), deadline),
      );
      if (read.isErr() || read.value?.status !== "success") {
        const error = read.isErr() ? read.error.cause : read.value?.error;
        notifyUserError(error, failureTitle);
        return false;
      }
      const { data } = read.value;
      if (
        !data ||
        data["updatedAt"] !== last.revision ||
        data[field] !== writing.base ||
        store.getState().edit !== current.edit ||
        !store.getState().draft
      ) {
        return false;
      }
      expected = last.revision;
    }
    if (!editable()) {
      return false;
    }
    const saved = await Result.tryPromise(
      async () => await persist(next, expected),
    );
    if (saved.isErr()) {
      // The write may have reached the server even when its answer did not.
      const error = saved.error.cause;
      const latest = store.getState();
      if (
        latest.draft &&
        !choice &&
        !(APIError.is(error) && error.status === 409)
      ) {
        store.setState({ draft: { ...latest.draft, uncertain: next } });
      }
      notifyUserError(error, failureTitle, {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
      if (choice && APIError.is(error) && error.status === 409) {
        await refresh();
      }
      return false;
    }
    const revision = saved.value.updatedAt;
    record.setState({ field, revision });
    store.setState((latest) => {
      const newer = latest.draft;
      if (
        latest.accepted !== base &&
        latest.accepted?.revision !== revision &&
        !newer
      ) {
        return latest;
      }
      return {
        accepted: { text: writing.text, revision },
        draft:
          !newer || latest.edit === current.edit
            ? null
            : { text: newer.text, base: next, revision },
      };
    });
    return true;
  });
  const save = (choice?: TextVersion) => {
    detached(
      duringPageWork(
        "write",
        async () => {
          if (choice) {
            setChoosing(true);
          }
          try {
            return await submit(choice);
          } finally {
            if (choice) {
              setChoosing(false);
            }
          }
        },
        { isDone: (stored) => stored },
      ),
      "knowledge.text-field-save",
    );
  };
  return {
    text: draft?.text ?? accepted?.text ?? value ?? "",
    change,
    save: (_text: string) => save(),
    submit: async () => await submit(),
    choice:
      draft && accepted && draft.revision !== accepted.revision
        ? {
            value: normalized(accepted.text),
            updatedAt: accepted.revision,
            busy: choosing,
            keep: () => save(accepted),
            take: () => {
              if (store.getState().accepted === accepted) {
                store.setState({ draft: null });
              }
            },
          }
        : null,
    editable,
    stillUnsaved: () => editable() && store.getState().draft !== null,
  };
};

export const useTimedTextFieldSave = (options: UseTextFieldSaveOptions) => {
  const draft = useTextFieldSave(options);
  const timed = useTimedSave({
    save: draft.submit,
    stillUnsaved: draft.stillUnsaved,
    waitMs: 1200,
  });
  useExternalSyncEffect(() => {
    if (!draft.editable()) {
      timed.cancel();
    }
  }, [draft, timed]);
  return {
    text: draft.text,
    choice: draft.choice,
    change: (text: string) => {
      draft.change(text);
      timed();
    },
    save: () => {
      if (!timed.isPending() && draft.stillUnsaved()) {
        timed();
      }
      timed.flush();
    },
  };
};
