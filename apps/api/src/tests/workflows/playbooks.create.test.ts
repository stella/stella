import * as v from "valibot";

import createPlaybook from "@/api/handlers/playbooks/create";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { playbookLibrary } from "@/api/tests/helpers/playbook-library-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createPlaybook,
  "a new playbook sent twice is one draft every colleague can open with its positions, and one for a document type the firm does not have is refused",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const library = await playbookLibrary(actors);
    await library.classify("lease");
    const position = {
      mode: "extract" as const,
      sourceId: Bun.randomUUIDv7(),
      issue: "Notice period",
      ask: {
        mode: "manual" as const,
        question: "How long is the notice period?",
        content: { version: 1 as const, type: "text" as const },
      },
      enabled: true,
    };
    const input = (by: keyof typeof people, documentTypeKey = "lease") =>
      request(createPlaybook, {
        by,
        method: "POST",
        route: "/v1/playbooks",
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: v.parse(createPlaybook.config.body, {
          name: "Leases",
          description: "What we accept in a lease",
          scope: { documentTypeKey },
          positions: { version: 3, items: [position] },
        }),
      });
    await expectRefusals(createPlaybook, library.read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    await verify({
      read: library.read,
      before: library.before,
      refused: input("lawyer", "licence"),
      refusal: {
        code: 400,
        response: {
          message: "Document type not found in this organization",
          retryable: false,
        },
      },
      retry: () => input("lawyer"),
      replay: "stored-response",
      seededIds: library.seededIds,
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, outcome: "created" }),
      },
      created: (id) =>
        library.added({
          id,
          name: "Leases",
          description: "What we accept in a lease",
          scope: { documentTypeKey: "lease" },
          status: "draft",
          positions: [{ issue: position.issue, sourceId: position.sourceId }],
        }),
    });
  },
);
