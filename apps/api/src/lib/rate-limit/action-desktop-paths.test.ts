import { describe, expect, test } from "bun:test";

import {
  ACTION_DESKTOP_PATHS,
  DESKTOP_PATH_NONE_REASONS,
} from "@/api/lib/rate-limit/action-desktop-paths";
import type { DesktopPath } from "@/api/lib/rate-limit/action-desktop-paths";
import { ACTION_KINDS } from "@/api/lib/rate-limit/action-kinds";
import type { ActionKind } from "@/api/lib/rate-limit/action-kinds";

const pathOf = (kind: ActionKind): DesktopPath => ACTION_DESKTOP_PATHS[kind];
const entries = Object.keys(ACTION_KINDS)
  .filter((kind): kind is ActionKind => kind in ACTION_DESKTOP_PATHS)
  .map((kind) => [kind, pathOf(kind)] as const);

describe("action desktop paths", () => {
  test("declares a path for exactly the registered action kinds", () => {
    expect(new Set(Object.keys(ACTION_DESKTOP_PATHS))).toEqual(
      new Set(Object.keys(ACTION_KINDS)),
    );
  });

  // A kind that never reaches a member's desktop is a visible decision: adding
  // one to this list is the diff a reviewer sees.
  test("keeps the cloud-only kinds to the pinned list", () => {
    const cloudOnly = Object.fromEntries(
      entries.flatMap(([kind, path]) =>
        path.mode === "none" ? [[kind, path.reason]] : [],
      ),
    );
    expect(cloudOnly).toEqual({
      "dictation.transcribe": "audio_input",
      "recording-transcription.start": "audio_input",
      "recording-transcription.background": "audio_input",
      "sharepoint-write.background": "no_model",
      "mcp.services/call": "no_model",
      "mcp.data/call": "no_model",
    });
  });

  test("uses every cloud-only reason it declares", () => {
    const used = new Set(
      entries.flatMap(([, path]) =>
        path.mode === "none" ? [path.reason] : [],
      ),
    );
    expect(used).toEqual(new Set(DESKTOP_PATH_NONE_REASONS));
  });

  test("gives no desktop path to a kind that consumes no services", () => {
    for (const [kind, path] of entries) {
      if (!ACTION_KINDS[kind].consumesServices) {
        expect({ kind, mode: path.mode }).toEqual({ kind, mode: "none" });
      }
    }
  });
});
