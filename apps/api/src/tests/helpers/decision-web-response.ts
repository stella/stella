import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";

type View = { showReaderControls: boolean; annotated: boolean };

/** Server-rendered HTML with reader controls enabled or disabled, and selectable anchors. */
export const webViewsOf = async (
  response: ReturnType<typeof projectDecisionReader>,
  views: readonly View[],
) => {
  const child = Bun.spawn(
    [process.execPath, "tests/fixtures/decision-response.fixture.tsx"],
    {
      cwd: path.resolve(import.meta.dir, "../../../../web"),
      env: process.env,
      stdin: new Blob([JSON.stringify({ decision: response, views })]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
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
        showReaderControls: v.boolean(),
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
