import * as v from "valibot";

import addColumn from "@/api/handlers/properties/create";
import { matterColumns } from "@/api/tests/helpers/matter-column-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  addColumn,
  "a new column a model fills waits for its first run and names the column it reads, colleagues see it, and one that reads another firm's column is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids } = actors;
    const columns = await matterColumns(actors);
    const input = (by: keyof typeof people, readsFrom = ids.propertyA1) =>
      request(addColumn, {
        by,
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/properties/:workspaceId",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(
          addColumn.config.body,
          columns.wanted.extracted(readsFrom),
        ),
      });
    await expectRefusals(addColumn, columns.read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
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
      created: (id) => columns.added(columns.extracted(id)),
    });
  },
);
