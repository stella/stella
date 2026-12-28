import * as v from "valibot";

import renameType from "@/api/handlers/document-types/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { typeLists } from "@/api/tests/helpers/document-type-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  renameType,
  "a renamed document type shows its new name and keeps its key and place, the other type is untouched, and another firm cannot rename it",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const { add, read } = typeLists(actors);
    const lease = await add("owner", "Lease", 0);
    const invoice = await add("owner", "Invoice", 1);
    const elsewhere = [await add("stranger", "Lease", 0)];
    const input = (by: keyof typeof people) =>
      request(renameType, {
        by,
        method: "PATCH",
        route: "/v1/document-types/:documentTypeId",
        params: { documentTypeId: lease.id },
        body: v.parse(renameType.config.body, { label: "Tenancy" }),
      });
    await expectRefusals(renameType, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
    ]);
    const renamed = { ...lease, label: "Tenancy" };
    await verify({
      read,
      before: { own: [lease, invoice], elsewhere, events: new Set() },
      refused: input("stranger"),
      refusal: { code: 404, response: { message: "Document type not found" } },
      retry: input("owner"),
      success: renamed,
      after: {
        own: [renamed, invoice],
        elsewhere,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
            resourceId: lease.id,
          },
        ]),
      },
    });
  },
);
