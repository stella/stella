import type { SafeId } from "@/api/lib/branded-types";
import type { RunOwner } from "@/api/lib/desktop-runner/store";
import { mintAgentRunToken } from "@/api/mcp/agent-run-token";
import {
  seedChatRun,
  seedComputer,
} from "@/api/tests/helpers/chat-run-fixture";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type StartChatRunOptions = {
  /** The chat's own matter, the only one the run's token reaches. */
  matterId?: SafeId<"workspace">;
  owner: RunOwner;
};

/**
 * A run going on a computer of the member, with the token it was given. A
 * run's token is good while the run is open, so a test takes the two together.
 */
export const startChatRun = async (
  db: TestDatabase,
  { matterId, owner }: StartChatRunOptions,
) => {
  const tokenMatterIds = matterId === undefined ? [] : [matterId];
  const desktopId = Bun.randomUUIDv7();
  await seedComputer(db, { desktopId, owner });
  const { runId, threadId } = await seedChatRun(db, {
    desktopId,
    matterId: matterId ?? null,
    owner,
    tokenMatterIds,
  });
  const { token } = await mintAgentRunToken({
    kind: "desktop_chat",
    organizationId: owner.organizationId,
    userId: owner.userId,
    runId,
    workspaceIds: tokenMatterIds,
  });
  return { runId, threadId, token };
};
