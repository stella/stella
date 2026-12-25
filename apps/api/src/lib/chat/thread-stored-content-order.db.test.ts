import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { rootDb, Transaction } from "@/api/db/root";
import { chatThreads } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { lockThreadStoredContentTransitionOnTx } from "@/api/lib/chat/thread-stored-content-egress";
import {
  lockChatThreadForTurnOnTx,
  lockChatThreadsBeforeMatterOnTx,
  lockChatThreadSettings,
  lockChatThreadWithLegalHoldFence,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import {
  lockWorkspacesForEntityCap,
  lockWorkspacesForEntityTransfer,
} from "@/api/lib/entity-cap-lock";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";

let db: typeof rootDb;
let ids: TestIds;

// timeout: the fixture initializes the PGlite schema
beforeAll(async () => {
  const fixture = await getRlsFixture();
  ids = fixture.ids;
  db = executeRowsDatabase(fixture.testDb);
}, 120_000);

afterAll(releaseRlsFixture);

type LockRow = (
  tx: Transaction,
  threadId: SafeId<"chatThread">,
) => Promise<unknown>;

const ROW_LOCKS: { lockRow: LockRow; name: string }[] = [
  {
    lockRow: async (tx, threadId) =>
      await lockChatThreadForTurnOnTx({ threadId, tx }),
    name: "for its turn",
  },
  {
    lockRow: async (tx, threadId) =>
      await lockChatThreadSettings(tx, eq(chatThreads.id, threadId)),
    name: "for its settings",
  },
  {
    lockRow: async (tx, threadId) =>
      await lockChatThreadWithLegalHoldFence({
        organizationId: ids.orgA,
        threadId,
        tx,
      }),
    name: "for a rewrite of its history",
  },
];

const INVERSION = "Take the chat's stored-content fence before its row";

describe.each(ROW_LOCKS)("a chat's row locked $name", ({ lockRow }) => {
  const chat = () => ids.chatThreadWorkspaceA1UserA2;

  test("refuses the chat's stored-content fence after it", async () => {
    const refused = await rejectionOf(
      db.transaction(async (tx) => {
        await lockRow(tx, chat());
        await lockThreadStoredContentTransitionOnTx(tx, chat());
      }),
    );
    expect(refused).toMatchObject({ message: INVERSION });
  });

  test("refuses it across savepoints, in and out", async () => {
    const inside = await rejectionOf(
      db.transaction(async (tx) => {
        await lockRow(tx, chat());
        await withAggregateSavepoint(tx, async (savepoint) => {
          await lockThreadStoredContentTransitionOnTx(savepoint, chat());
        });
      }),
    );
    expect(inside).toMatchObject({ message: INVERSION });

    const after = await rejectionOf(
      db.transaction(async (tx) => {
        await withAggregateSavepoint(tx, async (savepoint) => {
          await lockRow(savepoint, chat());
        });
        await lockThreadStoredContentTransitionOnTx(tx, chat());
      }),
    );
    expect(after).toMatchObject({ message: INVERSION });
  });

  test("follows the fence, which may then be asked for again", async () => {
    await db.transaction(async (tx) => {
      await lockThreadStoredContentTransitionOnTx(tx, chat());
      await lockRow(tx, chat());
      await lockThreadStoredContentTransitionOnTx(tx, chat());
    });
  });

  test("leaves another chat's fence free to take", async () => {
    await db.transaction(async (tx) => {
      await lockRow(tx, chat());
      await lockThreadStoredContentTransitionOnTx(
        tx,
        ids.chatThreadWorkspaceA1,
      );
    });
  });
});

describe("a chat's row and the matter's", () => {
  const chat = () => ids.chatThreadWorkspaceA1UserA2;

  test("refuses the chat after the matter is held for update", async () => {
    const refused = await rejectionOf(
      db.transaction(async (tx) => {
        await lockWorkspacesForEntityCap(tx, [ids.wsA1]);
        await withAggregateSavepoint(tx, async (savepoint) => {
          await lockChatThreadForTurnOnTx({ threadId: chat(), tx: savepoint });
        });
      }),
    );
    expect(refused).toMatchObject({
      message: "Take the chat's row before the matter row",
    });
  });

  test("refuses the chat's settings after the matter is held for update", async () => {
    const refused = await rejectionOf(
      db.transaction(async (tx) => {
        await lockWorkspacesForEntityCap(tx, [ids.wsA1]);
        await lockChatThreadSettings(tx, eq(chatThreads.id, chat()));
      }),
    );
    expect(refused).toMatchObject({
      message: "Take the chat's row before the matter row",
    });
  });

  test("lets a held chat be locked again under the matter", async () => {
    await db.transaction(async (tx) => {
      await lockChatThreadsBeforeMatterOnTx({ threadIds: [chat()], tx });
      await lockWorkspacesForEntityCap(tx, [ids.wsA1]);
      expect(await lockChatThreadForTurnOnTx({ threadId: chat(), tx })).toBe(
        true,
      );
    });
  });

  test("leaves the chat free beside a matter lock its messages pass", async () => {
    await db.transaction(async (tx) => {
      await lockWorkspacesForEntityTransfer(tx, [ids.wsA1]);
      expect(await lockChatThreadForTurnOnTx({ threadId: chat(), tx })).toBe(
        true,
      );
    });
  });
});
