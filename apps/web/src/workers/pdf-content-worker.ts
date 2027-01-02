/// <reference lib="webworker" />
import { fetchWithTimeout } from "@stll/fetch";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import initReader from "@stll/pdf-engine";
import init, { installContentFont } from "@stll/pdf-engine/content";
import editorUrl from "@stll/pdf-engine/content.wasm?url";
import readerUrl from "@stll/pdf-engine/darkline.wasm?url";
import dejavuBold from "@stll/pdf-engine/fonts/DejaVuSans-Bold.ttf?url";
import dejavu from "@stll/pdf-engine/fonts/DejaVuSans.ttf?url";
import devanagari from "@stll/pdf-engine/fonts/NotoSansDevanagari-Subset.ttf?url";
import hangul from "@stll/pdf-engine/fonts/NotoSansKR-Subset.ttf?url";
import han from "@stll/pdf-engine/fonts/NotoSansSC-Subset.ttf?url";
import thai from "@stll/pdf-engine/fonts/NotoSansThai-Subset.ttf?url";

import { telemetryErrorType } from "@/lib/analytics/error-diagnostics";
import {
  editContent,
  type EditReply,
  type EditRequest,
} from "@/lib/pdf/page-editor/content-edit";

const FONT_TIMEOUT_MS = 15_000;
const fontFor = (text: string, bold: boolean) => {
  if (/\p{Script=Hangul}/u.test(text)) {
    return hangul;
  }
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) {
    return han;
  }
  if (/\p{Script=Thai}/u.test(text)) {
    return thai;
  }
  if (/\p{Script=Devanagari}/u.test(text)) {
    return devanagari;
  }
  if (
    /[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Inherited}\p{Script=Common}]/u.test(
      text,
    )
  ) {
    return bold ? dejavuBold : dejavu;
  }
  return null;
};

/**
 * Reports that the worker failed, and with what kind of error. The error
 * itself stays here: `JSON.parse` and valibot quote what they read, which is
 * the document's text, in the message, the stack and the issues.
 */
const reportFault = (error: unknown) => {
  const fault = new Error("The PDF content worker failed");
  fault.name = telemetryErrorType(error);
  globalThis.reportError(fault);
};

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
      const url = fontFor(
        command.text,
        command.type === "text" ? command.bold : command.style.bold,
      );
      if (url && !installed.has(url)) {
        const response = await fetchWithTimeout(url, {
          timeout: { type: "total", ms: FONT_TIMEOUT_MS },
        });
        if (!response.ok) {
          return { type: "failed" };
        }
        const bytes = await readBodyWithIdleDeadline(response, {
          idleMs: FONT_TIMEOUT_MS,
          maxBytes: 4 * 1024 * 1024,
        });
        installContentFont(bytes, url === dejavuBold, false);
        installed.add(url);
      }
    }
    return await editContent(data);
  } catch (error) {
    // The engine refuses by throwing its reason as a plain string, such as
    // `encrypted` for a file with a password; the rest is a fault in here.
    if (typeof error === "string") {
      return { type: data.command.type === "inspect" ? "blocked" : "failed" };
    }
    reportFault(error);
    return { type: "failed" };
  }
};
globalThis.addEventListener(
  "message",
  ({ data }: MessageEvent<EditRequest>) => {
    handle(data)
      .then((result) => {
        const transfers: Transferable[] = [];
        if (result.type === "changed" || result.type === "prepared") {
          transfers.push(result.bytes.buffer);
        }
        globalThis.postMessage(result, transfers);
        return undefined;
      })
      .catch((error: unknown) => {
        reportFault(error);
        globalThis.postMessage({ type: "failed" } satisfies EditReply, []);
      });
  },
);
