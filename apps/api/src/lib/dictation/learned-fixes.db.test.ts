import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import type { DictationLearnedFixChange } from "@stll/api-contract/dictation-learned-fixes";
import { createTestClock } from "@stll/test-kit";

import { organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import { dictationLearnedFixes } from "@/api/db/schema";
import { decryptContent, encryptContent } from "@/api/lib/content-encryption";
import {
  changeLearnedFixes,
  clearLearnedFixes,
  readLearnedFixes,
  readSyncedDictationPreferences,
  toLearnedFixesAccountExport,
  writeSyncedDictationPreferences,
} from "@/api/lib/dictation/learned-fixes";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createScopedQuery,
  getTestDb,
  releaseTestDb,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const clock = createTestClock();
let db: TestDatabase;
const organizationId = mintAuthProviderId<"organization">();
const otherOrganizationId = mintAuthProviderId<"organization">();
const userId = mintAuthProviderId<"user">();
const colleagueId = mintAuthProviderId<"user">();

/** The member's own scope, as a signed-in request runs under row security. */
const as = (member: typeof userId, org = organizationId) => ({
  run: async <T>(fn: (tx: Transaction) => Promise<T>) =>
    await createScopedQuery(db)(
      [],
      org,
      // The scoped test transaction runs the statements a request's does.
      async (tx) => await fn(testTransaction(tx)),
      member,
    ),
  owner: { organizationId: org, userId: member },
});

const corrected = (
  seq: number,
  from: string,
  to: string,
): DictationLearnedFixChange => ({ seq, type: "corrected", from, to });

/** Each device's id, kept with its change numbers. */
const DEVICE = {
  laptop: "0b8f8f3e-2b1c-4f7a-9a6e-1c2d3e4f5a01",
  phone: "0b8f8f3e-2b1c-4f7a-9a6e-1c2d3e4f5a02",
} as const;

/** One fix learned on `device`, as its change number 1. */
const learnOne = async (member: ReturnType<typeof as>, device: string) =>
  await member.run(
    async (tx) =>
      await changeLearnedFixes(tx, member.owner, {
        generation: 0,
        device,
        changes: [corrected(1, "Hrubeš", "Hrubesch")],
      }),
  );

beforeAll(async () => {
  db = await getTestDb();
  await db.insert(organization).values(
    [organizationId, otherOrganizationId].map((id) => ({
      id,
      name: "Learned fixes fixture",
      slug: id,
      createdAt: new Date(clock.now()),
    })),
  );
  await db.insert(user).values(
    [userId, colleagueId].map((id) => ({
      id,
      name: "Fixture member",
      email: `${id}@example.test`,
      emailVerified: true,
    })),
  );
});

/** Each test starts with nothing learned, in any order. */
beforeEach(async () => {
  await db
    .delete(dictationLearnedFixes)
    .where(
      inArray(dictationLearnedFixes.organizationId, [
        organizationId,
        otherOrganizationId,
      ]),
    );
});

afterAll(async () => {
  await releaseTestDb();
});

describe("learned dictation fixes", () => {
  test("a member with nothing learned reads generation 0 and no fixes", async () => {
    const member = as(userId);
    expect(
      await member.run(async (tx) => await readLearnedFixes(tx, member.owner)),
    ).toEqual({ generation: 0, fixes: [] });
  });

  test("changes apply once, in order", async () => {
    const member = as(userId);
    const apply = async (
      changes: DictationLearnedFixChange[],
      device: string = DEVICE.laptop,
    ) =>
      await member.run(
        async (tx) =>
          await changeLearnedFixes(tx, member.owner, {
            generation: 0,
            device,
            changes,
          }),
      );
    await apply([corrected(1, "Hrubeš", "Hrubesch")]);
    // A retried change is not a second sighting.
    expect(await apply([corrected(1, "Hrubeš", "Hrubesch")])).toEqual({
      generation: 0,
      fixes: [{ from: "Hrubeš", to: "Hrubesch", seen: 1, status: "learning" }],
    });
    // Another device counts its own changes.
    expect(
      await apply([corrected(1, "Hrubeš", "Hrubesch")], DEVICE.phone),
    ).toEqual({
      generation: 0,
      fixes: [{ from: "Hrubeš", to: "Hrubesch", seen: 2, status: "on" }],
    });
    // The laptop's first change, retried after the phone's, still counts once.
    await apply([corrected(1, "Hrubeš", "Hrubesch")]);
    const [row] = await db.select().from(dictationLearnedFixes);
    // Inserted at revision 0; only the phone's change wrote again.
    expect(row?.revision).toBe(1);
  });

  test("another member, or the same member in another organization, sees none of it", async () => {
    const learned = await learnOne(as(userId), DEVICE.laptop);
    expect(learned.fixes).toHaveLength(1);
    const colleague = as(colleagueId);
    expect(
      await colleague.run(
        async (tx) => await readLearnedFixes(tx, colleague.owner),
      ),
    ).toEqual({ generation: 0, fixes: [] });
    const elsewhere = as(userId, otherOrganizationId);
    expect(
      await elsewhere.run(
        async (tx) => await readLearnedFixes(tx, elsewhere.owner),
      ),
    ).toEqual({ generation: 0, fixes: [] });
    // Row security hides the member's row from a colleague's scope even
    // when the query names it.
    expect(
      await colleague.run(
        async (tx) =>
          await tx
            .select({ userId: dictationLearnedFixes.userId })
            .from(dictationLearnedFixes)
            .where(eq(dictationLearnedFixes.userId, userId)),
      ),
    ).toEqual([]);
  });

  test("deleting everything clears every device, and changes made before it are dropped", async () => {
    const member = as(userId);
    await learnOne(member, DEVICE.laptop);
    const learned = await learnOne(member, DEVICE.phone);
    expect(learned.fixes).toHaveLength(1);
    expect(
      await member.run(
        async (tx) =>
          await clearLearnedFixes(tx, member.owner, { generation: 0 }),
      ),
    ).toEqual({ generation: 1, fixes: [] });
    const late = await member.run(
      async (tx) =>
        await changeLearnedFixes(tx, member.owner, {
          generation: 0,
          device: DEVICE.laptop,
          changes: [corrected(2, "Lorenc", "Lorentz")],
        }),
    );
    expect(late).toEqual({ generation: 1, fixes: [] });
    // The phone learns after the deletion; its numbers go on from before it.
    const current = await member.run(
      async (tx) =>
        await changeLearnedFixes(tx, member.owner, {
          generation: 1,
          device: DEVICE.phone,
          changes: [{ seq: 2, type: "taught", from: "Lorenc", to: "Lorentz" }],
        }),
    );
    expect(current).toEqual({
      generation: 1,
      fixes: [{ from: "Lorenc", to: "Lorentz", seen: 1, status: "on" }],
    });
    // The laptop's deletion, retried after its answer was lost, leaves what
    // the phone learned since.
    expect(
      await member.run(
        async (tx) =>
          await clearLearnedFixes(tx, member.owner, { generation: 0 }),
      ),
    ).toEqual(current);
  });

  test("a change repeated within one request is applied once", async () => {
    const member = as(colleagueId, otherOrganizationId);
    const fixes = await member.run(
      async (tx) =>
        await changeLearnedFixes(tx, member.owner, {
          generation: 0,
          device: DEVICE.laptop,
          changes: [
            corrected(1, "Hrubeš", "Hrubesch"),
            corrected(1, "Hrubeš", "Hrubesch"),
          ],
        }),
    );
    expect(fixes).toEqual({
      generation: 0,
      fixes: [{ from: "Hrubeš", to: "Hrubesch", seen: 1, status: "learning" }],
    });
  });

  test("the account export reads the fixes back", async () => {
    const member = as(colleagueId);
    await member.run(
      async (tx) =>
        await changeLearnedFixes(tx, member.owner, {
          generation: 0,
          device: DEVICE.laptop,
          changes: [{ seq: 1, type: "taught", from: "Novacek", to: "Nováček" }],
        }),
    );
    const [row] = await db
      .select()
      .from(dictationLearnedFixes)
      .where(
        and(
          eq(dictationLearnedFixes.organizationId, organizationId),
          eq(dictationLearnedFixes.userId, colleagueId),
        ),
      );
    if (row === undefined) {
      panic("The fixture row is missing");
    }
    expect(await toLearnedFixesAccountExport(organizationId, row)).toEqual({
      generation: 0,
      fixes: [{ from: "Novacek", to: "Nováček", seen: 1, status: "on" }],
      updatedAt: row.updatedAt.toISOString(),
    });
  });

  test("synced dictation preferences round-trip with monotonic LWW and survive clearing learned fixes", async () => {
    const member = as(colleagueId);
    const newer = {
      modelId: "elevenlabs/scribe-v3",
      cleanup: true,
      style: "notes" as const,
      translateTo: "en" as const,
      citations: "as-dictated" as const,
      cleanupInstructions: "Use British spelling.",
      cleanupModel: "anthropic::claude-haiku-4-5",
      updatedAt: 2000,
    };
    expect(
      await member.run(
        async (tx) =>
          await writeSyncedDictationPreferences(tx, member.owner, newer),
      ),
    ).toEqual(newer);

    // Older write does not overwrite newer preferences.
    const older = { ...newer, style: "casual" as const, updatedAt: 1000 };
    expect(
      await member.run(
        async (tx) =>
          await writeSyncedDictationPreferences(tx, member.owner, older),
      ),
    ).toEqual(newer);

    // Clearing learned fixes preserves synced dictation preferences.
    await member.run(
      async (tx) =>
        await clearLearnedFixes(tx, member.owner, { generation: 0 }),
    );
    expect(
      await member.run(
        async (tx) => await readSyncedDictationPreferences(tx, member.owner),
      ),
    ).toEqual(newer);
  });

  describe("a row written by a newer release", () => {
    const member = as(colleagueId, otherOrganizationId);
    const KNOWN = {
      modelId: null,
      cleanup: true,
      style: "polished",
      translateTo: null,
      citations: "written",
      cleanupInstructions: null,
      cleanupModel: null,
      updatedAt: 1000,
    } as const;
    /** The fields clients in use accept; they refuse an answer with more. */
    const clientSchema = v.strictObject({
      modelId: v.nullable(v.string()),
      cleanup: v.boolean(),
      style: v.string(),
      translateTo: v.nullable(v.string()),
      citations: v.string(),
      cleanupInstructions: v.nullable(v.string()),
      cleanupModel: v.nullable(v.string()),
      updatedAt: v.number(),
    });
    const mine = and(
      eq(dictationLearnedFixes.organizationId, otherOrganizationId),
      eq(dictationLearnedFixes.userId, colleagueId),
    );

    const store = async (content: unknown) => {
      const encrypted = await encryptContent(
        otherOrganizationId,
        JSON.stringify(content),
      );
      await db
        .insert(dictationLearnedFixes)
        .values({ ...member.owner, generation: 0, revision: 0, ...encrypted });
    };
    const stored = async (): Promise<unknown> => {
      const [row] = await db.select().from(dictationLearnedFixes).where(mine);
      if (row === undefined) {
        return panic("The fixture row is gone");
      }
      return JSON.parse(
        await decryptContent(otherOrganizationId, row.ciphertext, row.iv),
      );
    };
    const teach = async () =>
      await member.run(
        async (tx) =>
          await changeLearnedFixes(tx, member.owner, {
            generation: 0,
            device: DEVICE.phone,
            changes: [corrected(2, "Hrubeš", "Hrubesch")],
          }),
      );
    const prefer = async (updatedAt: number) =>
      await member.run(
        async (tx) =>
          await writeSyncedDictationPreferences(tx, member.owner, {
            ...KNOWN,
            style: "casual",
            updatedAt,
          }),
      );
    const newer = {
      fixes: [],
      devices: [{ device: DEVICE.phone, seq: 1, later: "device" }],
      preferences: { ...KNOWN, later: "preference" },
      later: { top: true },
    };

    test("keeps its unknown fields through every write and sends none", async () => {
      await store(newer);
      expect(Object.keys(await teach()).toSorted()).toEqual([
        "fixes",
        "generation",
      ]);
      const answers = [
        await member.run(
          async (tx) => await readSyncedDictationPreferences(tx, member.owner),
        ),
        await prefer(2000),
        // An older write loses, and its answer is the stored copy.
        await prefer(1500),
      ];
      for (const answer of answers) {
        expect(v.is(clientSchema, answer)).toBe(true);
      }
      expect(await stored()).toMatchObject({
        devices: [{ device: DEVICE.phone, seq: 2, later: "device" }],
        preferences: { style: "casual", updatedAt: 2000, later: "preference" },
        later: { top: true },
      });
    });

    test("loses what may have been learned when everything is deleted", async () => {
      await store(newer);
      await member.run(
        async (tx) =>
          await clearLearnedFixes(tx, member.owner, { generation: 0 }),
      );
      expect(await stored()).toEqual({
        fixes: [],
        devices: [],
        preferences: newer.preferences,
      });
    });

    test("gains no field when it had none this release does not know", async () => {
      await store({ fixes: [], devices: [], preferences: KNOWN });
      await teach();
      await prefer(2000);
      expect(await stored()).toEqual({
        fixes: [
          { from: "Hrubeš", to: "Hrubesch", seen: 1, status: "learning" },
        ],
        devices: [{ device: DEVICE.phone, seq: 2 }],
        preferences: { ...KNOWN, style: "casual", updatedAt: 2000 },
      });
    });
  });
});
