import { panic } from "better-result";
import path from "node:path";
import * as v from "valibot";

import type { projectDecisionReader } from "@/api/handlers/case-law/decisions/read-response";

export const mobilePageOf = async (
  response: ReturnType<typeof projectDecisionReader>,
) => {
  const child = Bun.spawn(
    [process.execPath, "src/test-support/decision-page-response.ts"],
    {
      cwd: path.resolve(import.meta.dir, "../../../../mobile"),
      stdin: new Blob([JSON.stringify(response)]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) {
    panic(`Mobile response reader failed: ${error}`);
  }
  const parsed: unknown = JSON.parse(output);
  return v.parse(
    v.object({
      page: v.object({
        bodyUnavailable: v.boolean(),
        blocks: v.array(v.unknown()),
        headnote: v.nullable(v.object({ label: v.string(), text: v.string() })),
      }),
      previousBlocks: v.array(v.unknown()),
      owners: v.array(v.object({ id: v.string(), text: v.string() })),
      wireHeadnote: v.nullable(v.string()),
    }),
    parsed,
  );
};
