import { useRef, useState } from "react";

import type { MatterOption } from "@/components/workspaces/matter-combobox";

/** Changing the keyed form retires its draft. Keep its original matter
 * selected until discard is explicit, including when clearing the picker. */
export const useQuickEntryMatter = (onChange: () => void) => {
  const dirtyRef = useRef<boolean | null>(null);
  const [matter, setMatter] = useState<MatterOption | null>(null);
  const [pending, setPending] = useState<{
    target: MatterOption | null;
  } | null>(null);
  const discardTo = (next: MatterOption | null) => {
    setPending(null);
    setMatter(next);
    onChange();
  };
  const request = (next: MatterOption | null) => {
    if (next?.id === matter?.id) {
      return;
    }
    if (dirtyRef.current) {
      setPending({ target: next });
      return;
    }
    discardTo(next);
  };
  return {
    matter,
    dirtyRef,
    request,
    discardTo,
    cancel: () => setPending(null),
    confirmation:
      pending === null ? null : { discard: () => discardTo(pending.target) },
  };
};
