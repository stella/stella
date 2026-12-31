import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { createApiClient } from "@stll/api-client";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { WebRoutes } from "@/generated/api-routes.gen";
import { keysOf } from "@/lib/arrays";
import { toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

import type { UnsavedPart } from "./editor-snapshot";
import {
  checkpointLeaveAction,
  isSameUpload,
  resolveCheckpointFailure,
  resolveEditSessionFailure,
  resolveTakenOverSession,
} from "./use-edit-session.logic";
import type { CheckpointOutcome, Upload } from "./use-edit-session.logic";

describe("a stored upload answers for the next one", () => {
  const COPY_ID = toSafeId<"unsavedDocumentCopy">(
    "019a0000-0000-7000-8000-000000000009",
  );
  const uploadOf = (changed: Partial<Upload> = {}): Upload => ({
    sessionId: "019a0000-0000-7000-8000-000000000008",
    file: new File(["draft"], "draft.docx", { type: DOCX_MIME_TYPE }),
    suggestions: [{ id: "one", appliedMode: "direct" }],
    held: { id: COPY_ID, revision: 1 },
    ...changed,
  });
  const unreadable = () => {
    const file = new File(["draft"], "draft.docx", { type: DOCX_MIME_TYPE });
    file.arrayBuffer = async () => {
      throw new DOMException("Not readable", "NotReadableError");
    };
    return file;
  };

  test("when both carry the same", async () => {
    expect(await isSameUpload(uploadOf(), uploadOf())).toBe(true);
    expect(
      await isSameUpload(uploadOf({ held: null }), uploadOf({ held: null })),
    ).toBe(true);
  });

  const differences: { of: string; next: Partial<Upload> }[] = [
    { of: "edit", next: { sessionId: "019a0000-0000-7000-8000-000000000007" } },
    { of: "file name", next: { file: new File(["draft"], "other.docx") } },
    { of: "letter", next: { file: new File(["drift"], "draft.docx") } },
    { of: "length", next: { file: new File(["drafts"], "draft.docx") } },
    { of: "acceptance", next: { suggestions: [] } },
    {
      of: "way of accepting",
      next: { suggestions: [{ id: "one", appliedMode: "tracked-changes" }] },
    },
    { of: "kept copy", next: { held: null } },
    {
      of: "state of the kept copy",
      next: { held: { id: COPY_ID, revision: 2 } },
    },
    { of: "readable file", next: { file: unreadable() } },
  ];
  test.each(differences)("but not for another $of", async ({ next }) => {
    expect(await isSameUpload(uploadOf(), uploadOf(next))).toBe(false);
    expect(await isSameUpload(uploadOf(next), uploadOf())).toBe(false);
  });
});

describe("checkpoint API failures", () => {
  const checkpointFailure = async (fetcher: () => Promise<Response>) => {
    const client = createApiClient<WebRoutes>("https://example.test", {
      fetcher,
    }).v1;
    const { error, headers } = await client["desktop-edit-sessions"]({
      sessionId: "019a0000-0000-7000-8000-000000000008",
    }).checkpoint.post({
      file: new File(["draft"], "draft.docx", { type: DOCX_MIME_TYPE }),
      sessionToken: "a".repeat(64),
    });
    return resolveCheckpointFailure(
      toAPIError(error ?? panic("Expected a failed checkpoint")),
      headers,
    );
  };

  test.each([
    { kind: "network", cause: new TypeError("Failed to fetch") },
    { kind: "timeout", cause: new DOMException("Timed out", "TimeoutError") },
    { kind: "aborted", cause: new DOMException("Aborted", "AbortError") },
  ])(
    "a $kind transport failure can retry on reconnect",
    async ({ kind, cause }) => {
      const failure = await checkpointFailure(async () => {
        throw cause;
      });
      expect(failure.type).toBe("unreachable");
      if (failure.type === "unreachable") {
        expect(failure.error.status).toBe(0);
        expect(failure.error.transportKind).toBe(kind);
        expect(failure.error.cause).toBe(cause);
      }
    },
  );

  test("a successful status with a lost response body is unacknowledged", async () => {
    const failure = await checkpointFailure(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(new TypeError("Connection interrupted"));
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    );
    expect(failure.type).toBe("unreachable");
  });

  test.each([
    { status: 408, expected: "unreachable" },
    { status: 500, expected: "unreachable" },
    { status: 503, expected: "unreachable" },
    { status: 401, expected: "refused" },
    { status: 403, expected: "refused" },
    { status: 413, expected: "refused" },
    { status: 429, expected: "busy" },
    { status: 404, expected: "recover" },
    { status: 409, expected: "recover" },
  ])("HTTP $status is $expected", async ({ status, expected }) => {
    const failure = await checkpointFailure(async () =>
      Response.json({ message: "Checkpoint not accepted" }, { status }),
    );
    expect(failure.type).toBe(expected);
  });
});

describe("leaving after the final checkpoint", () => {
  const untouched = { userEdited: false };
  const edited = { userEdited: true };
  const leavesWithoutSession = {
    nothing: "close",
    written: "stay",
    newer: "stay",
  } as const satisfies Record<UnsavedPart, "close" | "stay">;
  const ended = (
    checkpoint: CheckpointOutcome,
    unsaved: UnsavedPart = "nothing",
  ) => ({ checkpoint, unsaved });

  test("a saved checkpoint goes on to finalize", () => {
    for (const edits of [untouched, edited]) {
      expect(checkpointLeaveAction(ended({ type: "saved" }), edits)).toEqual({
        type: "finalize",
      });
    }
  });

  test("no session closes without an error only when nothing is unsaved", () => {
    for (const unsaved of keysOf(leavesWithoutSession)) {
      expect(
        checkpointLeaveAction(ended({ type: "noSession" }, unsaved), untouched),
      ).toEqual({ type: leavesWithoutSession[unsaved] });
    }
  });

  test("no session after the user typed keeps the document open", () => {
    // A concurrent checkpoint was taken over while this one serialized: the
    // session is gone and the edits exist only on screen.
    expect(checkpointLeaveAction(ended({ type: "noSession" }), edited)).toEqual(
      { type: "stay" },
    );
  });

  test("a lost lease keeps the final snapshot recovery action", () => {
    const outcome = { type: "recover", recover: async () => false } as const;
    for (const edits of [untouched, edited]) {
      expect(checkpointLeaveAction(ended(outcome, "written"), edits)).toBe(
        outcome,
      );
    }
  });

  test("a refused or unreachable checkpoint is reported with its cause", () => {
    const refused = toAPIError({ status: 500, value: { message: "boom" } });
    const unreachable = new TypeError("Failed to fetch");

    for (const unsaved of keysOf(leavesWithoutSession)) {
      expect(
        checkpointLeaveAction(
          ended({ type: "refused", error: refused }, unsaved),
          edited,
        ),
      ).toEqual({ type: "report", error: refused });
      expect(
        checkpointLeaveAction(
          ended({ type: "unreachable", error: unreachable }, unsaved),
          edited,
        ),
      ).toEqual({ type: "report", error: unreachable });
    }
  });
});

describe("edit session take-over", () => {
  test("a conflict on open releases the session instead of failing it", () => {
    expect(
      resolveEditSessionFailure({
        detail: "Desktop editing moved to another device.",
        hasUnsavedChanges: false,
        source: "open",
        status: 409,
      }),
    ).toEqual({
      status: "released",
      reason: "takenOver",
      hasUnsavedChanges: false,
    });
  });

  test("a conflict on checkpoint releases the session with the unsaved work", () => {
    expect(
      resolveTakenOverSession({ hasUnsavedChanges: true, status: 409 }),
    ).toEqual({
      status: "released",
      reason: "takenOver",
      hasUnsavedChanges: true,
    });
  });

  test("a conflict on finalize releases the session", () => {
    expect(
      resolveEditSessionFailure({
        detail: "Failed to save DOCX.",
        hasUnsavedChanges: true,
        source: "finalize",
        status: 409,
      }),
    ).toEqual({
      status: "released",
      reason: "takenOver",
      hasUnsavedChanges: true,
    });
  });

  test("leaves every other checkpoint failure to the autosave status", () => {
    expect(
      resolveTakenOverSession({ hasUnsavedChanges: true, status: 500 }),
    ).toBeNull();
  });
});

describe("edit session failures", () => {
  test("keeps auth, permission and unknown failures as errors", () => {
    expect(
      resolveEditSessionFailure({
        detail: undefined,
        hasUnsavedChanges: false,
        source: "open",
        status: 401,
      }),
    ).toEqual({
      status: "error",
      reason: "authRequired",
      source: "open",
      detail: undefined,
    });
    expect(
      resolveEditSessionFailure({
        detail: undefined,
        hasUnsavedChanges: false,
        source: "open",
        status: 403,
      }),
    ).toEqual({
      status: "error",
      reason: "permissionDenied",
      source: "open",
      detail: undefined,
    });
    expect(
      resolveEditSessionFailure({
        detail: "Failed to save DOCX.",
        hasUnsavedChanges: true,
        source: "finalize",
        status: 500,
      }),
    ).toEqual({
      status: "error",
      reason: "unknown",
      source: "finalize",
      detail: "Failed to save DOCX.",
    });
  });
});
