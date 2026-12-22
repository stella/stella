// The bridge cannot report a DOM bundle that never starts. Keep this timer
// on the native side and allow large files to make progress slice by slice.
const FIRST_PAGE_IDLE_MS = 15_000;
const scheduleDeadline = (expire: () => void) => {
  const timer = setTimeout(expire, FIRST_PAGE_IDLE_MS);
  return () => clearTimeout(timer);
};

export const watchFirstPage = (
  onFailed: () => void,
  schedule = scheduleDeadline,
) => {
  let phase: "loading" | "ready" | "closed" = "loading";
  const close = () => {
    phase = "closed";
    cancel();
  };
  const failed = () => {
    if (phase !== "closed") {
      close();
      onFailed();
    }
  };
  const expired = () => {
    if (phase === "loading") {
      failed();
    }
  };
  let cancel = schedule(expired);
  // A repeatedly reloading WebView asks for the same slices again.
  let furthest = -1;
  return {
    progress: (offset: number) => {
      if (phase === "loading" && offset > furthest) {
        furthest = offset;
        cancel();
        cancel = schedule(expired);
      }
    },
    ready: () => {
      if (phase === "closed") {
        return false;
      }
      phase = "ready";
      cancel();
      return true;
    },
    failed,
    close,
  };
};
