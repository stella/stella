import * as v from "valibot";

import annotate from "@/api/handlers/legal-reader/annotations/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { SPAN, statuteMarks } from "@/api/tests/helpers/reader-mark-workflow";
import { rlsActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  annotate,
  "a comment on a statute stands beside a colleague's shared one, once even when it is sent twice, only its author sees it, and it never replaces the colleague's",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { request, eventsAbout } = actors;
    const { comment, seenBy, shown, target, recorded } = statuteMarks(actors);
    const colleague = {
      by: "owner",
      body: "Compare the old wording",
      visibility: "shared",
    } as const;
    const theirs = await comment(colleague);
    const own = {
      by: "lawyer",
      body: "Counts from delivery",
      visibility: "private",
    } as const;
    const requestId = createSafeId<"legalReaderAnnotation">();
    const input = (id = requestId) =>
      request(annotate, {
        by: "lawyer",
        method: "POST",
        route: "/v1/reader/annotations",
        body: v.parse(annotate.config.body, {
          ...target,
          kind: "comment",
          body: own.body,
          requestId: id,
          spans: [SPAN],
        }),
      });
    const beside = {
      colleague: new Set([shown(theirs, colleague, "owner")]),
    };
    await verify({
      read: async () => ({
        own: await seenBy("lawyer"),
        colleague: await seenBy("owner"),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.STATUTE_ANNOTATION),
      }),
      before: {
        ...beside,
        own: new Set([shown(theirs, colleague, "lawyer")]),
        events: new Set(),
      },
      refused: input(theirs),
      refusal: {
        code: 409,
        response: {
          code: "annotation_request_id_used",
          message: "Annotation request ID was already used",
        },
      },
      retry: () => input(),
      replay: "stored-response",
      seededIds: [theirs],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ groupId: null, id, ids: [id] }),
      },
      created: (id) => ({
        ...beside,
        own: new Set([
          shown(theirs, colleague, "lawyer"),
          shown(id, own, "lawyer"),
        ]),
        events: new Set([recorded(AUDIT_ACTION.CREATE, id)]),
      }),
    });
  },
);
