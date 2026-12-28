import { eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  conflictChecks,
  contacts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import runCheck from "@/api/handlers/conflict-checks/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import {
  conflictCheckActors,
  conflictCheckFeatures,
} from "@/api/tests/helpers/conflict-check-workflow";
import {
  expectRefusals,
  FORBIDDEN,
  NOT_FOUND,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  runCheck,
  "suing a client of the firm is recorded as a potential conflict that names the matter the lawyer has open and only counts the one they cannot open",
  async (verify, fixture) => {
    const actors = await rlsActors(fixture);
    const { people, request, ids, testDb } = actors;
    const { target, kept, listed, events } = await conflictCheckActors(actors);
    const client = "Bohemia Textil, a.s.";
    await testDb
      .update(contacts)
      .set({
        type: "organization",
        displayName: client,
        organizationName: client,
      })
      .where(eq(contacts.id, ids.contactA));
    await testDb
      .update(workspaces)
      .set({ clientId: ids.contactA, leadUserId: people.owner.userId })
      .where(inArray(workspaces.id, [ids.wsA1, ids.wsA2]));
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId });
    const title = "New claim";
    const party = {
      type: "organization",
      role: "adverse",
      name: "BOHEMIA TEXTIL a.s.",
      aliases: [],
    } as const;
    const input = (by: "intern" | "lawyer") =>
      request(runCheck, {
        by,
        features: conflictCheckFeatures,
        method: "POST",
        route: "/v1/conflict-checks",
        body: v.parse(runCheck.config.body, { title, parties: [party] }),
      });
    const read = async () => ({
      checks: await listed(),
      events: await events(),
    });
    const seen = (check: typeof target) => ({ ...check, workspaceId: null });
    const pending = {
      title,
      outcome: "potential_conflict",
      decision: "pending",
      workspaceId: null,
    };
    await expectRefusals(runCheck, read, [
      {
        input: request(runCheck, {
          by: "lawyer",
          features: [],
          method: "POST",
          route: "/v1/conflict-checks",
          body: { title, parties: [party] },
        }),
        refusal: NOT_FOUND,
      },
    ]);
    await verify({
      read,
      before: {
        checks: new Set([seen(target), seen(kept)]),
        events: new Set(),
      },
      refused: input("intern"),
      refusal: FORBIDDEN,
      retry: input("lawyer"),
      seededIds: [target.id, kept.id],
      createdResponse: {
        idKey: "id",
        expected: (id) => ({
          id,
          ...pending,
          coverage: { contactsScreened: 2, gaps: [] },
          parties: [
            {
              party,
              hits: [
                {
                  contactId: ids.contactA,
                  contactName: client,
                  contactType: "organization",
                  tier: "exact_name",
                  score: 1,
                  matchedName: client,
                  evidence: {
                    nameScore: 1,
                    identifier: "not-compared",
                    birthDate: "not-compared",
                    entityType: "match",
                  },
                  severity: "potential_conflict",
                  matters: [
                    {
                      workspaceId: ids.wsA1,
                      name: "WS A1",
                      reference: "REF-A1",
                      relation: "client",
                      role: null,
                      state: "open",
                      severity: "potential_conflict",
                    },
                    // The fixture's client also opposes someone in it.
                    {
                      workspaceId: ids.wsA1,
                      name: "WS A1",
                      reference: "REF-A1",
                      relation: "matter_role",
                      role: "opposing_party",
                      state: "open",
                      severity: "information",
                    },
                  ],
                  walled: [
                    {
                      severity: "potential_conflict",
                      count: 1,
                      contacts: [
                        { userId: people.owner.userId, name: "User A1" },
                      ],
                      askAdministrator: false,
                    },
                  ],
                  deletedMatters: 0,
                },
              ],
              totalMatches: 1,
              truncated: false,
              incomplete: false,
            },
          ],
          decisionRevision: 0,
          decisionNote: null,
          consentReference: null,
          decidedBy: null,
          decidedAt: null,
          runBy: { userId: people.lawyer.userId, name: "Admin" },
        }),
        timestampFormat: "iso",
        readStoredTimestamps: async (id) => {
          const [row] = await testDb
            .select({ createdAt: conflictChecks.createdAt })
            .from(conflictChecks)
            .where(eq(conflictChecks.id, toSafeId<"conflictCheck">(id)));
          return row ?? { createdAt: new Date(Number.NaN) };
        },
      },
      created: (id) => ({
        checks: new Set([seen(target), seen(kept), { id, ...pending }]),
        events: new Set([
          {
            userId: people.lawyer.userId,
            action: AUDIT_ACTION.CREATE,
            resourceType: AUDIT_RESOURCE_TYPE.CONFLICT_CHECK,
            resourceId: id,
          },
        ]),
      }),
    });
  },
);
