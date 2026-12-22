import { useQueryClient } from "@tanstack/react-query";
import * as v from "valibot";

import { useObservedMutationState } from "@/lib/idempotency/use-observed-mutation-state";

/** Marks a save made by an inline field, whose refused text stays a draft. */
export const INLINE_FIELD_SAVE = { draft: "inline-field" } as const;

/** One field of an item whose saves share a mutation scope. The scope is
 *  their only queue, and it outlives the views that show the field. */
export type FieldSaveTarget = {
  scopeId: string;
  /** The key the item's saves send the field under. */
  field: string;
};

export type FieldSave = {
  id: number;
  value: string | null;
  status: "pending" | "stored" | "refused";
  origin: "inline-field" | "elsewhere";
};

type SubmittedMutation = {
  mutationId: number;
  options: { scope?: { id: string } | undefined };
  meta: Record<string, unknown> | undefined;
  state: {
    status: "idle" | "pending" | "success" | "error";
    variables: unknown;
  };
};

const SAVE_STATUS = {
  pending: "pending",
  success: "stored",
  error: "refused",
} as const;

const patchSchema = v.record(v.string(), v.unknown());
const fieldValueSchema = v.nullable(v.string());

const toFieldSave = (
  { mutationId, options, meta, state }: SubmittedMutation,
  { scopeId, field }: FieldSaveTarget,
): FieldSave | null => {
  if (options.scope?.id !== scopeId || state.status === "idle") {
    return null;
  }
  const patch = v.safeParse(patchSchema, state.variables);
  if (!patch.success || !(field in patch.output)) {
    return null;
  }
  const value = v.safeParse(fieldValueSchema, patch.output[field]);
  return value.success
    ? {
        id: mutationId,
        value: value.output,
        status: SAVE_STATUS[state.status],
        origin:
          meta?.["draft"] === INLINE_FIELD_SAVE.draft
            ? "inline-field"
            : "elsewhere",
      }
    : null;
};

/** The field's last save from any view, as shown and as of right now. */
export const useLastFieldSave = ({ scopeId, field }: FieldSaveTarget) => {
  const queryClient = useQueryClient();
  const saves = useObservedMutationState({
    filters: {
      predicate: (mutation) =>
        toFieldSave(mutation, { scopeId, field }) !== null,
    },
    select: (state, { mutationId, options, meta }) =>
      toFieldSave({ mutationId, options, meta, state }, { scopeId, field }),
  });
  const readLast = () =>
    queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => toFieldSave(mutation, { scopeId, field }))
      .findLast((save) => save !== null) ?? null;
  return { last: saves.at(-1) ?? null, readLast };
};
