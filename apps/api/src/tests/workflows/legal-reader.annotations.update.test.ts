import * as v from "valibot";

import changeMark from "@/api/handlers/legal-reader/annotations/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { statuteMarks } from "@/api/tests/helpers/reader-mark-workflow";
import { expectRefusals, rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  changeMark,
  "a reworded shared comment reads the same for a colleague, the author's other comment stays as it was, and the colleague cannot reword it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout } = actors;
    const { comment, seenBy, shown, recorded } = statuteMarks(actors);
    const first = {
      by: "lawyer",
      body: "Counts from delivery",
      visibility: "shared",
    } as const;
    const id = await comment(first);
    const other = {
      by: "lawyer",
      body: "Ask the client",
      visibility: "private",
    } as const;
    const otherId = await comment(other);
    const input = (by: keyof typeof people) =>
      request(changeMark, {
        by,
        method: "PATCH",
        route: "/v1/reader/annotations/:annotationId",
        params: { annotationId: id },
        body: v.parse(changeMark.config.body, {
          change: "body",
          body: "Counts from receipt",
        }),
      });
    const read = async () => ({
      own: await seenBy("lawyer"),
      colleague: await seenBy("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.STATUTE_ANNOTATION),
    });
    const refusal = {
      code: 404,
      response: { message: "Annotation not found" },
    };
    await expectRefusals(changeMark, read, [
      { input: input("stranger"), refusal },
    ]);
    const state = (mark: Parameters<typeof shown>[1]) => ({
      own: new Set([
        shown(id, mark, "lawyer"),
        shown(otherId, other, "lawyer"),
      ]),
      colleague: new Set([shown(id, mark, "owner")]),
    });
    await verify({
      read,
      before: { ...state(first), events: new Set() },
      refused: input("owner"),
      refusal,
      retry: input("lawyer"),
      success: { ok: true },
      after: {
        ...state({ ...first, body: "Counts from receipt" }),
        events: new Set([recorded(AUDIT_ACTION.UPDATE, id)]),
      },
    });
  },
);
