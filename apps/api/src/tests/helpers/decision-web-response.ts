import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";

type View = { hydrated: boolean; annotated: boolean };

/** Actual SSR and mounted anchor owners in the reader's DOM workspace. */
export const webViewsOf = async (
  response: ReturnType<typeof projectDecisionReader>,
  views: readonly View[],
) => {
  const child = Bun.spawn([process.execPath, "tests/decision-response.tsx"], {
    cwd: path.resolve(
      import.meta.dir,
      "../../../../../packages/decision-reader",
    ),
    env: process.env,
    stdin: new Blob([JSON.stringify({ decision: response, views })]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) {
    panic(`Reader response capture failed: ${error}`);
  }
  const value: unknown = JSON.parse(output);
  return v.parse(
    v.array(
      v.object({
        hydrated: v.boolean(),
        annotated: v.boolean(),
        html: v.string(),
        owners: v.array(
          v.object({
            anchorId: v.string(),
            id: v.nullable(v.string()),
            text: v.string(),
          }),
        ),
      }),
    ),
    value,
  );
};

export const webPageOf = async (
  response: ReturnType<typeof projectDecisionReader>,
  options: { hydrated?: boolean; annotated?: boolean } = {},
) => {
  const [view] = await webViewsOf(response, [
    {
      hydrated: options.hydrated ?? true,
      annotated: options.annotated ?? false,
    },
  ]);
  if (view === undefined) {
    panic("Reader response capture omitted its view");
  }
  return { html: view.html, owners: view.owners };
};
