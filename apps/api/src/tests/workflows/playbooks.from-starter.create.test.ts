import { panic } from "better-result";
import * as v from "valibot";

import createFromStarter from "@/api/handlers/playbooks/from-starter/create";
import { findStarterPlaybook } from "@/api/lib/workflow/starter-playbooks";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { playbookLibrary } from "@/api/tests/helpers/playbook-library-workflow";
import {
  expectNoChange,
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createFromStarter,
  "a starter becomes the firm's own draft with every position under a new id, taking it again opens the same playbook, and it waits for its document type",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request } = actors;
    const library = await playbookLibrary(actors);
    const starter =
      findStarterPlaybook("nda") ?? panic("Missing starter playbook");
    const input = (by: keyof typeof people) =>
      request(createFromStarter, {
        by,
        method: "POST",
        route: "/v1/playbooks/from-starter",
        getOrgAISettings: createTestOrgAISettingsGetter(),
        body: v.parse(createFromStarter.config.body, {
          starterId: starter.starterId,
        }),
      });
    await expectRefusals(createFromStarter, library.read, [
      { input: input("intern"), refusal: FORBIDDEN },
    ]);
    const issues = starter.positions.items.map(({ issue }) => issue);
    const bundled = new Set(
      starter.positions.items.map(({ sourceId }) => sourceId),
    );
    // The new position ids are the clone's own, so they are read as "new".
    const read = async () => {
      const { own, ...rest } = await library.read();
      return {
        ...rest,
        own: new Set(
          Array.from(own, ({ positions, ...playbook }) => ({
            ...playbook,
            issues: positions.map(({ issue }) => issue),
            newPositions: new Set(
              positions
                .map(({ sourceId }) => sourceId)
                .filter((sourceId) => !bundled.has(sourceId)),
            ).size,
          })),
        ),
      };
    };
    const before = await read();
    await verify({
      read,
      before,
      refused: input("lawyer"),
      refusal: {
        code: 400,
        response: {
          message: "Document type not found in this organization",
          retryable: false,
        },
      },
      recover: async () => {
        await library.classify(starter.documentTypeKey);
      },
      retry: input("lawyer"),
      seededIds: library.seededIds,
      createdResponse: {
        idKey: "id",
        expected: (id) => ({ id, outcome: "created" }),
      },
      created: (id) => {
        const { events } = library.added({
          id,
          name: starter.name,
          description: starter.description,
          scope: null,
          status: "draft",
          positions: [],
        });
        return {
          ...before,
          own: new Set([
            ...before.own,
            {
              id,
              name: starter.name,
              description: starter.description,
              scope: { documentTypeKey: starter.documentTypeKey },
              status: "draft",
              issues,
              newPositions: issues.length,
            },
          ]),
          events,
        };
      },
    });
    const known = new Set(library.seededIds);
    const created = Array.from((await read()).own).find(
      ({ id }) => !known.has(id),
    );
    await expectNoChange(createFromStarter, read, {
      input: input("lawyer"),
      value: { id: created?.id, outcome: "existing" },
    });
  },
);
