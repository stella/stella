import type { AdmitLiveRead } from "@/api/lib/rate-limit/public-corpus-live-read";

/** Reads live at once: for a handler called without a request to budget. */
export const admitEveryLiveRead: AdmitLiveRead = async (read) => await read();
