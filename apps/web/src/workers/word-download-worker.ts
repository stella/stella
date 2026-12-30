/// <reference lib="webworker" />
import { readWordDownload } from "@/lib/files/read-word-download";

const handle = async (blob: Blob) => {
  const report = await readWordDownload(blob);
  globalThis.postMessage(report, { transfer: [] });
};
globalThis.addEventListener("message", (event: MessageEvent<Blob>) => {
  handle(event.data).catch((error: unknown) => globalThis.reportError(error));
});
