import { panic } from "better-result";
import { setSystemTime } from "bun:test";
import * as v from "valibot";

import { correspondence, entities, workspaceMembers } from "@/api/db/schema";
import listCorrespondence from "@/api/handlers/workspaces/correspondence/list";
import updateCorrespondence from "@/api/handlers/workspaces/correspondence/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
  shownBy,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  updateCorrespondence,
  "a letter handed to a colleague on the matter shows them and its state, the letter beside it stays open, and nobody outside the matter can be given it",
  async (verify, fixture) => {
    const { people, request, eventsAbout, ids, testDb } =
      await rlsActors(fixture);
    await testDb
      .insert(workspaceMembers)
      .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId })
      .onConflictDoNothing();
    const file = async (subject: string) => {
      const id = createSafeId<"correspondence">();
      const sourceEntityId = createSafeId<"entity">();
      await testDb.insert(entities).values({
        id: sourceEntityId,
        workspaceId: ids.wsA1,
        kind: "document",
        name: subject,
      });
      const [row] = await testDb
        .insert(correspondence)
        .values({
          id,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          channel: "email",
          direction: "in",
          source: "upload",
          sourceEntityId,
          originalSignature: { status: "unverified" },
          messageId: `<${id}@example.test>`,
          contentHash: "a".repeat(64),
          dedupKey: id.replaceAll("-", "").repeat(2),
          from: { address: "client@example.test", name: null },
          to: [{ address: "office@example.test", name: null }],
          cc: [],
          subject,
          receivedAt: new Date("2026-11-02T10:00:00Z"),
          references: [],
          bodyText: "",
        })
        .returning();
      return row ?? panic("The letter is not stored");
    };
    const letter = await file("Lease notice");
    const beside = await file("Invoice query");
    const input = (
      by: keyof typeof people,
      assigneeId: string = people.lawyer.userId,
    ) => {
      const matter = by === "stranger" ? ids.wsB1 : ids.wsA1;
      return request(updateCorrespondence, {
        by,
        matter,
        method: "PATCH",
        route: "/v1/workspaces/:workspaceId/correspondence/:correspondenceId",
        params: { workspaceId: matter, correspondenceId: letter.id },
        body: v.parse(updateCorrespondence.config.body, {
          handlingState: "handled",
          ...(by === "stranger" ? {} : { assigneeId }),
        }),
      });
    };
    const read = async () => {
      const { items } = await shownBy(
        listCorrespondence,
        v.object({
          items: v.array(
            v.object({
              id: v.string(),
              subject: v.string(),
              handlingState: v.string(),
              assigneeId: v.nullable(v.string()),
            }),
          ),
        }),
        request(listCorrespondence, {
          by: "lawyer",
          matter: ids.wsA1,
          method: "GET",
          route: "/v1/workspaces/:workspaceId/correspondence",
          params: { workspaceId: ids.wsA1 },
          query: {},
        }),
      );
      return {
        letters: new Set(items),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.CORRESPONDENCE),
      };
    };
    const open = ({ id, subject }: typeof letter) => ({
      id,
      subject,
      handlingState: "new",
      assigneeId: null,
    });
    const handled = {
      handlingState: "handled",
      assigneeId: people.lawyer.userId,
    };
    const notOnMatter = {
      code: 400,
      response: { message: "Assignee must belong to the matter" },
    };
    await expectRefusals(updateCorrespondence, read, [
      { input: input("owner", people.intern.userId), refusal: notOnMatter },
      { input: input("intern"), refusal: FORBIDDEN },
      {
        input: input("stranger"),
        refusal: {
          code: 404,
          response: { message: "Correspondence not found" },
        },
      },
    ]);
    const {
      organizationId: _organizationId,
      workspaceId: _workspaceId,
      contentHash: _contentHash,
      dedupKey: _dedupKey,
      intake: _intake,
      authenticatedSenderAddress: _authenticatedSenderAddress,
      spf: _spf,
      dkim: _dkim,
      dmarc: _dmarc,
      alignedIdentifier: _alignedIdentifier,
      ...shown
    } = letter;
    const updatedAt = new Date("2026-12-01T09:00:00.000Z");
    setSystemTime(updatedAt);
    try {
      await verify({
        read,
        before: {
          letters: new Set([open(letter), open(beside)]),
          events: new Set(),
        },
        refused: input("owner", people.stranger.userId),
        refusal: notOnMatter,
        retry: () => input("owner"),
        replay: "same-success",
        success: { record: { ...shown, ...handled, updatedAt } },
        after: {
          letters: new Set([{ ...open(letter), ...handled }, open(beside)]),
          events: new Set([
            {
              userId: people.owner.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.CORRESPONDENCE,
              resourceId: letter.id,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
