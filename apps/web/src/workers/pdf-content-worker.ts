/// <reference lib="webworker" />
import initReader from "@stll/pdf-engine";
import init from "@stll/pdf-engine/content";
import editorUrl from "@stll/pdf-engine/content.wasm?url";
import readerUrl from "@stll/pdf-engine/darkline.wasm?url";

import { loadContentFont } from "@/lib/pdf/content-font-loader";
import {
  editContent,
  type EditReply,
  type EditRequest,
} from "@/lib/pdf/page-editor/content-edit";

const initialize = async () => {
  await Promise.all([
    init({ module_or_path: editorUrl }),
    initReader({ module_or_path: readerUrl }),
  ]);
  return new Set<string>();
};
let initialized: ReturnType<typeof initialize> | undefined;
const handle = async (data: EditRequest): Promise<EditReply> => {
  initialized ??= initialize();
  const installed = await initialized;
  try {
    const { command } = data;
    if (command.type === "text" || command.type === "replace") {
      const loaded = await loadContentFont(
        command.text,
        command.type === "text" ? command.bold : command.style.bold,
        installed,
      );
      if (!loaded) {
        return { type: "failed" };
      }
    }
    return await editContent(data);
  } catch {
    return { type: data.command.type === "inspect" ? "blocked" : "failed" };
  }
};
globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<EditRequest>) => {
    handle(data)
      .then((result) => {
        const transfers: Transferable[] = [];
        if (result.type === "changed") {
          transfers.push(result.bytes.buffer);
        }
        globalThis.postMessage(result, transfers);
        return undefined;
      })
      .catch((error: unknown) => {
        globalThis.reportError(error);
        globalThis.postMessage({ type: "failed" } satisfies EditReply, []);
      });
  },
);
