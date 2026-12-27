import { deepStrictEqual, match, strictEqual } from "node:assert";
import * as v from "valibot";

import addColumns from "@/api/handlers/properties/batch/create";
import { matterColumns } from "@/api/tests/helpers/matter-column-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  addColumns,
  "two columns sent together are both added in their order, once even when they are sent twice, and one that cannot be added keeps the other out",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const columns = await matterColumns(actors);
    const input = (by: keyof typeof people, readsFrom = ids.propertyA1) =>
      request(addColumns, {
        by,
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/properties/:workspaceId/batch",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(addColumns.config.body, {
          items: [columns.wanted.typed, columns.wanted.extracted(readsFrom)],
        }),
      });
    await expectRefusals(addColumns, columns.read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    // The matter has one file column, so an AI column could read it unnamed.
    // Another one in the same request leaves the choice open.
    const ambiguous = await addColumns.handler(
      request(addColumns, {
        by: "lawyer",
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/properties/:workspaceId/batch",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(addColumns.config.body, {
          items: [
            {
              name: "Other files",
              contentType: "file",
              toolType: "manual-input",
            },
            { ...columns.wanted.extracted(), dependencies: undefined },
          ],
        }),
      }),
    );
    const { code, response } = v.parse(
      v.object({
        code: v.number(),
        response: v.object({ code: v.string(), hint: v.string() }),
      }),
      ambiguous,
    );
    strictEqual(code, 422);
    strictEqual(response.code, "ai-column-input-required");
    // The other column's id is minted by the request.
    const [stored, minted, ...more] = response.hint
      .replace("Candidate file columns: ", "")
      .split(", ")
      .toSorted((left) => (left === ids.filePropertyA1 ? -1 : 1));
    strictEqual(stored, ids.filePropertyA1);
    match(minted ?? "", /^[0-9a-f-]{36}$/u);
    deepStrictEqual(more, []);
    deepStrictEqual(await columns.read(), columns.before);
    await verify({
      read: columns.read,
      before: columns.before,
      refused: input("lawyer", ids.propertyB1),
      refusal: {
        code: 422,
        response: { message: "Dependency property not found" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: columns.seededIds,
      createdPair: {
        list: "ids",
        beside: {},
        state: (typed, extracted) =>
          columns.added(columns.typed(typed), columns.extracted(extracted)),
      },
    });
  },
);
