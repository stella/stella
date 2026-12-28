import * as v from "valibot";

import annotateSection from "@/api/handlers/library/editions/annotations/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { bookMarks, SPAN } from "@/api/tests/helpers/reader-mark-workflow";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  annotateSection,
  "a shared comment on a book's section is there for the colleague who opens it, once even when it is sent twice, and a section of another book or a reader of another firm is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout } = actors;
    const { seenBy, shown, recorded, params, otherEditionId } =
      await bookMarks(actors);
    const mark = {
      by: "lawyer",
      body: "Counts from delivery",
      visibility: "shared",
    } as const;
    const input = (
      by: keyof typeof people,
      editionId: typeof otherEditionId = params.editionId,
    ) =>
      request(annotateSection, {
        by,
        method: "POST",
        route:
          "/v1/library/editions/:editionId/sections/:sectionId/annotations",
        params: { ...params, editionId },
        body: v.parse(annotateSection.config.body, {
          kind: "comment",
          body: mark.body,
          visibility: mark.visibility,
          spans: [SPAN],
        }),
      });
    const read = async () => ({
      own: await seenBy("lawyer"),
      colleague: await seenBy("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LIBRARY_EDITION),
    });
    const refusal = {
      code: 404,
      response: {
        code: "library_section_not_found",
        message: "Library section not found",
      },
    };
    await expectRefusals(annotateSection, read, [
      { input: input("stranger"), refusal },
    ]);
    await verify({
      read,
      before: { own: new Set(), colleague: new Set(), events: new Set() },
      refused: input("lawyer", otherEditionId),
      refusal,
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [params.editionId, params.sectionId],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ groupId: null, id, ids: [id] }),
      },
      created: (id) => ({
        own: new Set([shown(id, mark, "lawyer")]),
        colleague: new Set([shown(id, mark, "owner")]),
        events: new Set([recorded(AUDIT_ACTION.CREATE)]),
      }),
    });
  },
);
