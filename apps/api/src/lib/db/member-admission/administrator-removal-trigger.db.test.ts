import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: PGlite;

/** A login that may write memberships and has no right to the record. */
const LOGIN = "membership_writer";

// timeout: builds the whole schema in process when no snapshot is ready.
beforeAll(async () => {
  client = await createTestPglite();
  await client.exec(`
    CREATE ROLE ${LOGIN} BYPASSRLS;
    GRANT USAGE ON SCHEMA public TO ${LOGIN};
    GRANT SELECT, INSERT, UPDATE ON member TO ${LOGIN};
  `);
}, 120_000);

afterAll(async () => {
  await client.close();
});

const createPerson = async () => {
  const id = Bun.randomUUIDv7();
  await client.query(
    `INSERT INTO "user" (id, name, email) VALUES ($1, 'Jana Malá', $2)`,
    [id, `${id}@removal.test`],
  );
  return id;
};

const insertMember = async (organizationId: string, userId: string) =>
  await client.query(
    `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'member', now())`,
    [Bun.randomUUIDv7(), organizationId, userId],
  );

const createOrganization = async () => {
  const organizationId = Bun.randomUUIDv7();
  const ownerId = await createPerson();
  await client.query(
    `INSERT INTO organization (id, name, slug, created_at) VALUES ($1, 'Removal', $1, now())`,
    [organizationId],
  );
  await client.query(
    `INSERT INTO organization_access_states (organization_id, state, origin) VALUES ($1, 'self_managed_keys', 'creation') ON CONFLICT (organization_id) DO NOTHING`,
    [organizationId],
  );
  await client.query(
    `INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ($1, $2, $3, 'owner', now())`,
    [Bun.randomUUIDv7(), organizationId, ownerId],
  );
  return organizationId;
};

const keepOut = async (organizationId: string, userId: string) => {
  await client.query(
    `INSERT INTO organization_member_removal (organization_id, user_id, removed_at) VALUES ($1, $2, now())`,
    [organizationId, userId],
  );
};

const as = async <T>(role: string, run: () => Promise<T>): Promise<T> => {
  await client.exec(`SET ROLE ${role}`);
  try {
    return await run();
  } finally {
    await client.exec("RESET ROLE");
  }
};

test("a login without rights to the record is refused by it all the same", async () => {
  const organizationId = await createOrganization();
  const [removed, other] = [await createPerson(), await createPerson()];
  await keepOut(organizationId, removed);

  const refused = await as(
    LOGIN,
    async () => await rejectionOf(insertMember(organizationId, removed)),
  );
  await as(LOGIN, async () => await insertMember(organizationId, other));

  expect(refused).toMatchObject({
    code: "23514",
    constraint: "member_organization_removal",
  });
  const { rows } = await client.query<{ user_id: string }>(
    `SELECT user_id FROM member WHERE organization_id = $1 AND role = 'member'`,
    [organizationId],
  );
  expect(rows).toEqual([{ user_id: other }]);
});

test("a record in one organization keeps nobody out of another", async () => {
  const [first, second] = [
    await createOrganization(),
    await createOrganization(),
  ];
  const person = await createPerson();
  await keepOut(first, person);

  await insertMember(second, person);

  const { rows } = await client.query<{ organization_id: string }>(
    `SELECT organization_id FROM member WHERE user_id = $1`,
    [person],
  );
  expect(rows).toEqual([{ organization_id: second }]);
});

test("someone who is a member stays one and can be given another role", async () => {
  const organizationId = await createOrganization();
  const person = await createPerson();
  await insertMember(organizationId, person);
  await keepOut(organizationId, person);

  await client.query(
    `UPDATE member SET role = 'admin' WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, person],
  );

  const { rows } = await client.query<{ role: string }>(
    `SELECT role FROM member WHERE user_id = $1`,
    [person],
  );
  expect(rows).toEqual([{ role: "admin" }]);
});

test.each(["REPEATABLE READ", "SERIALIZABLE"])(
  "a membership is not written from a %s snapshot, which cannot see a removal it waited for",
  async (isolation) => {
    const organizationId = await createOrganization();
    const person = await createPerson();

    await client.exec(`BEGIN ISOLATION LEVEL ${isolation}`);
    const refused = await rejectionOf(insertMember(organizationId, person));
    await client.exec("ROLLBACK");

    expect(refused).toMatchObject({
      code: "23514",
      constraint: "member_organization_removal_read_committed",
    });
  },
);

test("the check runs as the owner of the record, whom its row security lets read", async () => {
  const { rows } = await client.query(
    `SELECT check_function.prosecdef AS as_owner,
            check_function.proowner = record.relowner AS same_owner
       FROM pg_proc AS check_function, pg_class AS record
      WHERE check_function.oid = 'public.enforce_organization_member_removal()'::regprocedure
        AND record.oid = 'public.organization_member_removal'::regclass`,
  );
  expect(rows).toEqual([{ as_owner: true, same_owner: true }]);
});

test("nobody but its owner may call the check", async () => {
  const { rows } = await client.query<{ allowed: boolean }>(
    `SELECT has_function_privilege(role, 'public.enforce_organization_member_removal()', 'EXECUTE') AS allowed FROM unnest(ARRAY['stella', $1]) AS role`,
    [LOGIN],
  );
  expect(rows).toEqual([{ allowed: false }, { allowed: false }]);
});
