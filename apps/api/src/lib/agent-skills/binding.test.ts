import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { SafeDb } from "@/api/db/safe-db";
import { contacts, workspaceMembers, workspaces } from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import {
  NO_SKILL_BINDING_SCOPE,
  resolveSkillBindingScope,
  skillBindingAllows,
  UNBOUND,
} from "@/api/lib/agent-skills/binding";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const ids = createTestIds();

let database: TestDatabase;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

const newClient = async () => {
  const id = createSafeId<"contact">();
  await database.insert(contacts).values({
    id,
    organizationId: ids.orgA,
    type: "person",
    displayName: "Client",
  });
  return id;
};

type NewMatterOptions = { open?: boolean };

/** A matter of `clientId`; `open` puts the person asking on its team. */
const newMatter = async (
  clientId: SafeId<"contact"> | null,
  { open = true }: NewMatterOptions = {},
) => {
  const id = createSafeId<"workspace">();
  await database.insert(workspaces).values({
    id,
    organizationId: ids.orgA,
    clientId,
    name: "Lease",
    reference: `L-${id.slice(-8)}`,
    status: "active",
  });
  if (open) {
    await database.insert(workspaceMembers).values({
      id: createSafeId<"workspaceMember">(),
      workspaceId: id,
      userId: ids.userA1,
    });
  }
  return id;
};

const scopeOf = async (
  homeWorkspaceId: SafeId<"workspace"> | null,
  otherWorkspaceIds: SafeId<"workspace">[],
) =>
  (
    await resolveSkillBindingScope({
      homeWorkspaceId,
      otherWorkspaceIds,
      safeDb: asTestRaw<SafeDb>(
        createMembershipSafeDb(database, {
          organizationId: ids.orgA,
          userId: ids.userA1,
          serverValidatedWorkspaceIds: [],
        }),
      ),
    })
  ).unwrap();

type BoundTo = {
  matter: SafeId<"workspace">;
  client: SafeId<"contact">;
};

/** Which skills a conversation may use: free ones, and ones bound to these. */
const allowedIn = (scope: SkillBindingScope, { matter, client }: BoundTo) => ({
  unbound: skillBindingAllows(scope, UNBOUND),
  ofMatter: skillBindingAllows(scope, {
    boundClientId: null,
    boundWorkspaceId: matter,
  }),
  ofClient: skillBindingAllows(scope, {
    boundClientId: client,
    boundWorkspaceId: null,
  }),
});

const UNBOUND_ONLY = { unbound: true, ofMatter: false, ofClient: false };

describe("the skills a conversation may use", () => {
  test("a conversation outside a matter uses unbound skills only", async () => {
    const client = await newClient();
    const matter = await newMatter(client);

    expect(
      allowedIn(await scopeOf(null, [matter]), { matter, client }),
    ).toEqual(UNBOUND_ONLY);
    expect(allowedIn(NO_SKILL_BINDING_SCOPE, { matter, client })).toEqual(
      UNBOUND_ONLY,
    );
  });

  test("a conversation in one matter uses the skills of that matter and of its client", async () => {
    const client = await newClient();
    const matter = await newMatter(client);
    const scope = await scopeOf(matter, [matter]);

    expect(allowedIn(scope, { matter, client })).toEqual({
      unbound: true,
      ofMatter: true,
      ofClient: true,
    });
    expect(
      allowedIn(scope, {
        matter: await newMatter(client),
        client: await newClient(),
      }),
    ).toEqual(UNBOUND_ONLY);
  });

  test("another matter of the same client leaves the client's skills, not the matter's", async () => {
    const client = await newClient();
    const matter = await newMatter(client);

    expect(
      allowedIn(await scopeOf(matter, [await newMatter(client)]), {
        matter,
        client,
      }),
    ).toEqual({ unbound: true, ofMatter: false, ofClient: true });
  });

  test("a matter of another client leaves unbound skills only", async () => {
    const client = await newClient();
    const matter = await newMatter(client);
    const other = await newMatter(await newClient());

    expect(
      allowedIn(await scopeOf(matter, [other]), { matter, client }),
    ).toEqual(UNBOUND_ONLY);
  });

  test("a matter that is closed to the person leaves unbound skills only", async () => {
    const client = await newClient();
    const matter = await newMatter(client);
    const closed = await newMatter(client, { open: false });

    expect(
      allowedIn(await scopeOf(closed, []), { matter: closed, client }),
    ).toEqual(UNBOUND_ONLY);
    // Even beside an open matter of the same client.
    expect(
      allowedIn(await scopeOf(matter, [closed]), { matter, client }),
    ).toEqual(UNBOUND_ONLY);
  });

  test("a matter without a client uses its own skills and no client's", async () => {
    const matter = await newMatter(null);

    expect(
      allowedIn(await scopeOf(matter, []), {
        matter,
        client: await newClient(),
      }),
    ).toEqual({ unbound: true, ofMatter: true, ofClient: false });
  });
});
