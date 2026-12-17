import { useState } from "react";

// The markdown editor reads its initial text only on mount. Pin the matching
// timestamp before even the first keystroke or background refetch.
export const useBillingDraftSnapshot = <T>(initial: T) => {
  const [snapshot] = useState(() => initial);
  return snapshot;
};

// Give each opening a fresh query even when the previous file is still cached.
export const useBillingDraftSession = <T extends { id: string }>() => {
  const [session, setSession] = useState<{ file: T | null; revision: number }>({
    file: null,
    revision: 0,
  });
  const open = (file: T | null) =>
    setSession((previous) => ({
      file,
      revision: previous.revision + 1,
    }));
  return { ...session, open };
};
