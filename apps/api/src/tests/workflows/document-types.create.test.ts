import * as v from "valibot";

import createType from "@/api/handlers/document-types/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { typeLists } from "@/api/tests/helpers/document-type-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createType,
  "a new document type is offered last, once even when it is sent twice, with a key of its own beside a type that had its name before, and a blank name or one in use is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const { add, read } = typeLists(actors);
    const lease = await add("owner", "Tenancy", 0, "lease");
    const elsewhere = [await add("stranger", "Lease", 0)];
    const input = (by: keyof typeof people, label = " Lease ") =>
      request(createType, {
        by,
        method: "POST",
        route: "/v1/document-types",
        body: v.parse(createType.config.body, { label }),
      });
    await expectRefusals(createType, read, [
      { input: input("lawyer"), refusal: FORBIDDEN },
      {
        input: input("owner", "tenancy "),
        refusal: {
          code: 409,
          response: {
            code: "document_type_name_taken",
            message: "Another document type already has this name",
            hint: "Choose a name no other document type of the organization has.",
            documentTypeName: "Tenancy",
            retryable: false,
          },
        },
      },
    ]);
    const added = { key: "lease-2", label: "Lease", sortOrder: 1 };
    await verify({
      read,
      before: { own: [lease], elsewhere, events: new Set() },
      refused: input("owner", "   "),
      refusal: { code: 400, response: { message: "Label is required" } },
      retry: () => input("owner"),
      replay: "stored-response",
      seededIds: [lease, ...elsewhere].map(({ id }) => id),
      createdResponse: { idKey: "id", expected: (id) => ({ id, ...added }) },
      created: (id) => ({
        own: [lease, { id, ...added }],
        elsewhere,
        events: new Set([
          {
            userId: people.owner.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.DOCUMENT_TYPE,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
