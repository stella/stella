import * as v from "valibot";

import reorderTypes from "@/api/handlers/document-types/reorder";
import {
  VERSION_CONFLICT_ERROR_CODE,
  versionConflictMessage,
} from "@/api/lib/optimistic-concurrency";
import { typeLists } from "@/api/tests/helpers/document-type-workflow";
import {
  expectNoChange,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  reorderTypes,
  "document types are offered in the order the administrator put them, and another firm's administrator moves none of them",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const { add, read } = typeLists(actors);
    const lease = await add("owner", "Lease", 0);
    const invoice = await add("owner", "Invoice", 1);
    const notice = await add("owner", "Notice", 2);
    const foreign = await add("stranger", "Lease", 5);
    const input = (by: keyof typeof people) =>
      request(reorderTypes, {
        by,
        method: "POST",
        route: "/v1/document-types/reorder",
        body: v.parse(reorderTypes.config.body, {
          expectedOrder:
            by === "stranger"
              ? foreign.id
              : [lease.id, invoice.id, notice.id].join(","),
          orderedIds: [notice.id, foreign.id, lease.id, invoice.id].filter(
            (id) => by !== "stranger" || id !== foreign.id,
          ),
        }),
      });
    const beside = { elsewhere: [foreign], events: new Set() };
    await expectNoChange(reorderTypes, read, {
      input: input("stranger"),
      value: {},
    });
    await verify({
      read,
      before: { ...beside, own: [lease, invoice, notice] },
      refused: input("lawyer"),
      refusal: FORBIDDEN,
      retry: () => input("owner"),
      replay: {
        code: 409,
        response: {
          code: VERSION_CONFLICT_ERROR_CODE,
          message: versionConflictMessage({ resource: "Order" }),
        },
      },
      success: {},
      after: {
        ...beside,
        own: [notice, lease, invoice].map((type, sortOrder) => ({
          ...type,
          sortOrder,
        })),
      },
    });
  },
);
