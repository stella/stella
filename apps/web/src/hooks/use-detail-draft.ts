import { useState } from "react";

// A refresh owns untouched fields. Only a user edit can create a patch,
// and a divergent read of that same field cannot be resolved by leaving.
export const useDetailDraft = <T>(current: T, key: (value: T) => string) => {
  const [edit, setEdit] = useState<{ base: string; value: T } | null>(null);
  const latest = key(current);
  // An empty date can still carry the selected precision. Keep this UI
  // choice while the source is unchanged but never publish it as an edit.
  const active =
    edit !== null && (edit.base === latest || key(edit.value) !== edit.base)
      ? edit
      : null;
  const dirty = active !== null && key(active.value) !== latest;
  return {
    value: active === null ? current : active.value,
    dirty,
    conflict: dirty && active.base !== latest,
    change: (value: T) =>
      setEdit({
        base: dirty && key(value) !== latest ? active.base : latest,
        value,
      }),
    release: () => setEdit((pending) => (pending === edit ? null : pending)),
  };
};
