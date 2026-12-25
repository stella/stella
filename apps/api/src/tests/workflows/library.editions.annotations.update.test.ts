import * as v from "valibot";

import changeSectionMark from "@/api/handlers/library/editions/annotations/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { bookMarks } from "@/api/tests/helpers/reader-mark-workflow";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  changeSectionMark,
  "a private comment on a book its author shares appears for the colleague, the author's other comment stays private, and nobody shares it through another book or for the author",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout } = actors;
    const { comment, seenBy, shown, recorded, params, otherEditionId } =
      await bookMarks(actors);
    const mark = {
      by: "lawyer",
      body: "Counts from delivery",
      visibility: "private",
    } as const;
    const id = await comment(mark);
    const other = { ...mark, body: "Ask the client" };
    const otherId = await comment(other);
    const input = (
      by: keyof typeof people,
      editionId: typeof otherEditionId = params.editionId,
    ) =>
      request(changeSectionMark, {
        by,
        method: "PATCH",
        route: "/v1/library/editions/:editionId/annotations/:annotationId",
        params: { editionId, annotationId: id },
        body: v.parse(changeSectionMark.config.body, {
          change: "visibility",
          visibility: "shared",
        }),
      });
    const read = async () => ({
      own: await seenBy("lawyer"),
      colleague: await seenBy("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.LIBRARY_EDITION),
    });
    const refusal = {
      code: 404,
      response: { message: "Annotation not found" },
    };
    await expectRefusals(changeSectionMark, read, [
      { input: input("owner"), refusal },
      { input: input("stranger"), refusal },
    ]);
    const shared = { ...mark, visibility: "shared" } as const;
    await verify({
      read,
      before: {
        own: new Set([
          shown(id, mark, "lawyer"),
          shown(otherId, other, "lawyer"),
        ]),
        colleague: new Set(),
        events: new Set(),
      },
      refused: input("lawyer", otherEditionId),
      refusal,
      retry: input("lawyer"),
      success: { ok: true },
      after: {
        own: new Set([
          shown(id, shared, "lawyer"),
          shown(otherId, other, "lawyer"),
        ]),
        colleague: new Set([shown(id, shared, "owner")]),
        events: new Set([recorded(AUDIT_ACTION.UPDATE)]),
      },
    });
  },
);
