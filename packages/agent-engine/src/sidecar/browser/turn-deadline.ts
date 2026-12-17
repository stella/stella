import { panic } from "better-result";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { Temporal } from "@stll/time";

// The desktop test, fake agent and holder are separate processes. Share an
// absolute expiry, then use local timers. Only one turn runs at a time.
const now = () => Temporal.Now.instant().epochMilliseconds;
const failureFile = (file: string) => `${file}.timeout`;

export const beginBrowserTurn = (file: string, timeoutMs: number) => {
  const end = now() + timeoutMs;
  rmSync(failureFile(file), { force: true });
  writeFileSync(file, String(end));
  return {
    remainingMs: () => Math.max(0, end - now()),
    check: () => {
      const failure = failureFile(file);
      if (existsSync(failure)) {
        const first = readFileSync(failure, "utf-8").split("\n").find(Boolean);
        if (first !== undefined) {
          panic(`Browser turn timed out waiting for ${first}`);
        }
      }
    },
  };
};

// Leave a second at each boundary for the parent to observe the failure.
// Report before aborting so a stalled browser's cleanup cannot hide it.
export const browserOperation = (
  file: string,
  operation: "Browser.getVersion" | `MCP ${string}`,
) => {
  const end = Number(readFileSync(file, "utf-8"));
  if (!Number.isSafeInteger(end) || end <= 0) {
    panic("Invalid browser turn deadline");
  }
  const reserve = operation === "Browser.getVersion" ? 2000 : 1000;
  const controller = new AbortController();
  const expire = () => {
    try {
      appendFileSync(failureFile(file), `${operation}\n`);
    } finally {
      controller.abort(
        new DOMException(`Timed out waiting for ${operation}`, "AbortError"),
      );
    }
  };
  const left = end - now() - reserve;
  const timer = left > 0 ? setTimeout(expire, left) : undefined;
  if (timer === undefined) {
    expire();
  }
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
};
