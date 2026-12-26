import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import readAIConfig from "@/api/handlers/organization-settings/read-ai-config";
import getSignal from "@/api/handlers/signals/get";
import getSkillProposal from "@/api/handlers/skills/proposals/get";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import {
  draft,
  DRAFT_START,
  proposalsOf,
  seedWaiting,
} from "@/api/tests/helpers/law-draft-runs";
import { lawMembersOf } from "@/api/tests/helpers/law-member-computers";
import { takeLawSuggestions } from "@/api/tests/helpers/law-suggestions";

const START = new Date(DRAFT_START);

type Reads = {
  settings: () => Promise<unknown>;
  signal: () => Promise<unknown>;
  proposal: () => Promise<unknown>;
};

/** One change of an organization without a key, and what its owner's screens read. */
const withChange = async (
  run: (
    world: Reads & {
      state: (
        next: Parameters<typeof takeLawSuggestions>[2],
      ) => ReturnType<typeof takeLawSuggestions>;
      members: ReturnType<typeof lawMembersOf>;
      userId: Awaited<ReturnType<typeof seedWaiting>>["userId"];
      write: () => Promise<string>;
    },
  ) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const fixture = await seedWaiting(db, 1);
      const { organizationId, skillId, userId } = fixture;
      try {
        const [signalId = panic("Missing signal")] = await fixture.signalIds();
        const members = lawMembersOf(db, organizationId);
        const context = {
          audit: NO_AUDIT,
          memberRole: sessionMemberRole("owner"),
          user: { id: userId },
          session: { activeOrganizationId: organizationId },
          scopedDb: fixture.scopedDb,
          safeDb: fixture.safeDb,
        };
        await run({
          members,
          userId,
          state: async (next) =>
            await takeLawSuggestions(db, organizationId, next),
          write: async () =>
            await draft(db, {
              fixture,
              signalId,
              computers: members.computers(),
            }),
          settings: async () =>
            await readAIConfig.handler(
              createTestHandlerContext<
                Parameters<typeof readAIConfig.handler>[0]
              >(context),
            ),
          signal: async () =>
            await getSignal.handler(
              createTestHandlerContext<Parameters<typeof getSignal.handler>[0]>(
                { ...context, params: { signalId } },
              ),
            ),
          proposal: async () => {
            const [proposal = panic("Missing proposal")] = await proposalsOf(
              db,
              signalId,
            );
            return await getSkillProposal.handler(
              createTestHandlerContext<
                Parameters<typeof getSkillProposal.handler>[0]
              >({ ...context, params: { skillId, proposalId: proposal.id } }),
            );
          },
        });
      } finally {
        await fixture.cleanup();
      }
    },
  );

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "what screens read of law suggestions",
  () => {
    test("the settings say whether the switch can be on, and what writes now", async () => {
      await withChange(async ({ members, settings, state, userId }) => {
        expect(await settings()).toMatchObject({
          lawSuggestions: { enabled: true, available: true, writer: "own_key" },
        });
        await state({ key: false, computers: "off" });
        expect(await settings()).toMatchObject({
          lawSuggestions: { available: false, writer: "nothing" },
        });
        await state({ key: false });
        expect(await settings()).toMatchObject({
          lawSuggestions: { available: true, writer: "nothing" },
        });
        const colleague = await members.add();
        await members.agree(colleague, START);
        expect(await settings()).toMatchObject({
          lawSuggestions: { available: true, writer: "member_computers" },
        });
        await members.decline(colleague, START);
        expect(await settings()).toMatchObject({
          lawSuggestions: { writer: "nothing" },
        });
        await state({ key: false, since: null });
        await members.agree(userId, START);
        expect(await settings()).toMatchObject({
          lawSuggestions: { enabled: false, available: true, writer: null },
        });
        await members.cleanup();
      });
    });

    test("a signal says until when it waits, and the proposal where it was written", async () => {
      await withChange(async (world) => {
        const { members, proposal, signal, state, userId, write } = world;
        await state({ key: false });
        await members.agree(userId, START);
        expect(await signal()).toMatchObject({ waitsForComputerUntil: null });
        expect(await write()).toBe("waiting");
        expect(await signal()).toMatchObject({
          waitsForComputerUntil: "2098-02-03T06:00:00.000Z",
        });
        await members.connect(userId, START);
        expect(await write()).toBe("drafted");
        expect(await signal()).toMatchObject({ waitsForComputerUntil: null });
        expect(await proposal()).toMatchObject({
          writtenOn: { target: "desktop", harness: "claude-code" },
        });
      });
    });

    test.each([
      { agreed: true, reason: "no_computer_answered" },
      { agreed: false, reason: "no_member_agreed" },
    ])("a proposal from the cloud says $reason", async ({ agreed, reason }) => {
      await withChange(async ({ members, proposal, userId, write }) => {
        if (agreed) {
          await members.agree(userId, START);
        }
        expect(await write()).toBe("drafted");
        expect(await proposal()).toMatchObject({
          writtenOn: { target: "cloud", reason },
        });
      });
    });
  },
);
