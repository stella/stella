import * as v from "valibot";

import saveTemplate from "@/api/handlers/view-templates/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { LAYOUT, savedViews } from "@/api/tests/helpers/saved-view-workflow";

testRlsWriteWorkflow(
  saveTemplate,
  "a layout saved as a template joins the lawyer's own templates once, a colleague with a template of that name keeps theirs, and a name the lawyer already used is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids } = actors;
    const views = savedViews(actors);
    const used = await views.template("lawyer", "Files");
    const colleague = await views.template("owner", "Leases");
    const input = (by: keyof typeof people, name = "Leases") =>
      request(saveTemplate, {
        by,
        matter: ids.wsA1,
        method: "PUT",
        route: "/v1/view-templates/:workspaceId",
        params: { workspaceId: ids.wsA1 },
        body: v.parse(saveTemplate.config.body, { name, layout: LAYOUT.table }),
      });
    const read = async () => ({
      own: await views.templates("lawyer"),
      colleague: await views.templates("owner"),
      events: await eventsAbout(AUDIT_RESOURCE_TYPE.VIEW_TEMPLATE),
    });
    await expectRefusals(saveTemplate, read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read,
      before: {
        own: new Set([used]),
        colleague: new Set([colleague]),
        events: new Set(),
      },
      refused: input("lawyer", used.name),
      refusal: {
        code: 409,
        response: { message: "A view template with this name already exists" },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: [used.id, colleague.id],
      created: (id) => ({
        own: new Set([used, { id, name: "Leases", layoutType: "table" }]),
        colleague: new Set([colleague]),
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.VIEW_TEMPLATE,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
