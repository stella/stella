import { panic } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { templates } from "@/api/db/schema";
import {
  DD_REPORT_KEY,
  getBuiltinReportTemplate,
  initBuiltinReportTemplates,
  isCloneableBuiltin,
} from "@/api/handlers/reports/builtin-templates";
import cloneReport from "@/api/handlers/reports/builtins/clone";
import listReports from "@/api/handlers/reports/templates/list";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  cloneReport,
  "a customized built-in report is offered beside the built-in for the firm alone with the same document inside, and an unknown report leaves no file",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, eventsAbout, ids, testDb } = actors;
    await initBuiltinReportTemplates();
    const builtin = getBuiltinReportTemplate(DD_REPORT_KEY);
    if (!builtin || !isCloneableBuiltin(builtin)) {
      panic("Missing report");
    }
    const store = startFakeS3();
    try {
      const input = (by: keyof typeof people, key = DD_REPORT_KEY) =>
        request(cloneReport, {
          by,
          matter: ids.wsA1,
          method: "POST",
          route: "/v1/workspaces/:workspaceId/reports/templates/clone-builtin",
          params: { workspaceId: ids.wsA1 },
          body: v.parse(cloneReport.config.body, { key }),
        });
      const offered = async (by: "owner" | "stranger") => {
        const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
        const { stored } = await shownBy(
          listReports,
          v.object({
            stored: v.array(v.object({ id: v.string(), name: v.string() })),
          }),
          request(listReports, {
            by,
            matter,
            method: "GET",
            route: "/v1/workspaces/:workspaceId/reports/templates",
            params: { workspaceId: matter },
          }),
        );
        return stored;
      };
      const read = async () => ({
        own: await offered("owner"),
        elsewhere: await offered("stranger"),
        documents: await testDb
          .select({
            id: templates.id,
            fileName: templates.fileName,
            sizeBytes: templates.sizeBytes,
          })
          .from(templates)
          .where(eq(templates.kind, "report")),
        files: Array.from(store.objects.values(), ({ bytes }) =>
          Bun.hash(bytes),
        ),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.TEMPLATE),
      });
      await expectRefusals(cloneReport, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        {
          input: input("lawyer", "table-report"),
          refusal: {
            code: 400,
            response: {
              code: "validation_error",
              message:
                'Built-in report template "table-report" cannot be customized.',
            },
          },
        },
      ]);
      const bytes = new Uint8Array(await builtin.loadBuffer());
      await verify({
        read,
        before: {
          own: [],
          elsewhere: [],
          documents: [],
          files: [],
          events: new Set(),
        },
        refused: input("lawyer", "missing"),
        refusal: {
          code: 400,
          response: {
            code: "validation_error",
            message: "Unknown built-in report template: missing",
          },
        },
        retry: () => input("lawyer"),
        replay: "stored-response",
        seededIds: [],
        createdResponse: {
          idKey: "templateId",
          expected: (templateId) => ({ templateId }),
        },
        created: (id) => ({
          own: [{ id, name: `${builtin.name} (copy)` }],
          elsewhere: [],
          documents: [
            {
              id,
              fileName: `${builtin.name} (copy).docx`,
              sizeBytes: bytes.byteLength,
            },
          ],
          files: [Bun.hash(bytes)],
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.CREATE,
              resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE,
              resourceId: id,
            },
          ]),
        }),
      });
    } finally {
      store.stop();
    }
  },
);
