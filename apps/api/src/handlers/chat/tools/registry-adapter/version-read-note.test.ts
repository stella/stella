import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { toSafeId } from "@/api/lib/branded-types";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import { describeVersionRead } from "./version-read-note";

const DOCUMENT_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ID = "00000000-0000-4000-8000-000000000002";

const EARLIER = {
  type: "earlier",
  entityId: toSafeId<"entity">(DOCUMENT_ID),
  workspaceId: toSafeId<"workspace">("00000000-0000-4000-8000-000000000003"),
  fieldId: toSafeId<"field">("00000000-0000-4000-8000-000000000004"),
  versionId: toSafeId<"entityVersion">("00000000-0000-4000-8000-000000000005"),
  versionNumber: 1,
  fileName: "lease.docx",
  mimeType: DOCX_MIME_TYPE,
} as const satisfies ShownVersion;

const UNAVAILABLE = {
  type: "unavailable",
  entityId: EARLIER.entityId,
  workspaceId: EARLIER.workspaceId,
} as const satisfies ShownVersion;

/** Each tool's call that concerns one document, and what its note says while
 *  an earlier version of that document is on screen. */
const CALLS = [
  {
    toolName: "search_across_matters",
    callOn: (documentId: string) => ({
      args: { query: "roof" },
      data: { hits: [{ documentId }] },
    }),
    note: "from its current version, not from the version on screen",
  },
  {
    toolName: "read_document_review",
    callOn: (documentId: string) => ({ args: { document_id: documentId } }),
    note: "not the one on the user's screen",
  },
  {
    toolName: "run_document_review",
    callOn: (documentId: string) => ({ args: { document_id: documentId } }),
    note: "not the one on the user's screen",
  },
  {
    toolName: "reformat_into_template",
    callOn: (documentId: string) => ({ args: { document_id: documentId } }),
    note: "This is version 1 (not the current one)",
  },
  {
    toolName: "reformat_into_template_download",
    callOn: (documentId: string) => ({ args: { document_id: documentId } }),
    note: "This is version 1 (not the current one)",
  },
] as const;

const noteOf = async ({
  callOn,
  documentId,
  shownVersion,
  toolName,
}: Pick<(typeof CALLS)[number], "callOn" | "toolName"> & {
  documentId: string;
  shownVersion: ShownVersion | undefined;
}) =>
  Result.unwrap(
    await describeVersionRead({
      ...callOn(documentId),
      context: { scopedDb: createScopedDbMock({}).scopedDb, shownVersion },
      toolName,
    }),
  );

describe("the version a tool's answer is about", () => {
  test.each(CALLS)(
    "$toolName says so for the open document only",
    async ({ callOn, note, toolName }) => {
      const call = { callOn, toolName };

      expect(
        await noteOf({
          ...call,
          documentId: DOCUMENT_ID,
          shownVersion: EARLIER,
        }),
      ).toContain(note);
      expect(
        await noteOf({ ...call, documentId: OTHER_ID, shownVersion: EARLIER }),
      ).toBeUndefined();
      expect(
        await noteOf({
          ...call,
          documentId: DOCUMENT_ID,
          shownVersion: undefined,
        }),
      ).toBeUndefined();
    },
  );

  test.each([{ shownVersion: EARLIER }, { shownVersion: UNAVAILABLE }])(
    "a review of a whole matter says so in the open document's matter only ($shownVersion.type)",
    async ({ shownVersion }) => {
      const noteIn = async (matterId: string) =>
        Result.unwrap(
          await describeVersionRead({
            args: { matter_id: matterId },
            context: {
              scopedDb: createScopedDbMock({}).scopedDb,
              shownVersion,
            },
            toolName: "run_playbook",
          }),
        );

      expect(await noteIn(EARLIER.workspaceId)).toContain(
        "not the one on the user's screen",
      );
      expect(await noteIn(OTHER_ID)).toBeUndefined();
    },
  );
});
