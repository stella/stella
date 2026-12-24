import type { RefObject } from "react";

// Folio refreshes its imperative handle on prop changes. The backing
// editor lasts for one mount, even when React reuses the ref on remount.
export const captureDocxEditor = <
  TEditor extends { getEditor: () => object | null },
>(
  ref: RefObject<TEditor | null>,
) => {
  const editor = ref.current?.getEditor();
  return () => {
    const handle = ref.current;
    return editor && handle?.getEditor() === editor ? handle : null;
  };
};
