import { expect, test } from "bun:test";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import { OAUTH_GRANTING_SESSION_BACKFILL as REPAIR } from "./oauth-granting-session-backfill";
import type { OnlineMigrationConnection } from "./online-migration-connection";

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;

const connectionOver = (client: PgliteClient) =>
  ({
    execute: async (statement, params = []) => {
      await client.query(statement, [...params]);
    },
    query: async (statement, params = []) =>
      (await client.query(statement, [...params])).rows,
    release: () => {},
  }) satisfies OnlineMigrationConnection;

const id = () => Bun.randomUUIDv7();

const seed = async (client: PgliteClient) => {
  const userId = id();
  await client.query(
    `INSERT INTO public."user" (id, name, email) VALUES ($1, 'Grant fixture', $2)`,
    [userId, `grant-${userId}@stella.dev`],
  );
  const clientId = `client-${id()}`;
  await client.query(
    `INSERT INTO public.oauth_client (id, client_id, redirect_uris)
     VALUES ($1, $2, ARRAY[]::text[])`,
    [id(), clientId],
  );
  const session = async () => {
    const sessionId = id();
    await client.query(
      `INSERT INTO public.session (id, user_id, token, expires_at, updated_at)
       VALUES ($1, $2, $3, now() - interval '1 day', now())`,
      [sessionId, userId, `token-${sessionId}`],
    );
    return sessionId;
  };
  const consent = async (
    referenceId: string | null,
    grantingSessionId: string | null,
  ) => {
    const consentId = id();
    await client.query(
      `INSERT INTO public.oauth_consent
         (id, client_id, user_id, reference_id, scopes, granting_session_id)
       VALUES ($1, $2, $3, $4, ARRAY['openid'], $5)`,
      [consentId, clientId, userId, referenceId, grantingSessionId],
    );
    return consentId;
  };
  const refresh = async (
    referenceId: string | null,
    sessionId: string | null,
    createdAt: string,
  ) => {
    const refreshId = id();
    await client.query(
      `INSERT INTO public.oauth_refresh_token
         (id, token, client_id, user_id, reference_id, session_id, expires_at,
          scopes, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days',
               ARRAY['offline_access'], $7::timestamptz)`,
      [
        refreshId,
        `refresh-${refreshId}`,
        clientId,
        userId,
        referenceId,
        sessionId,
        createdAt,
      ],
    );
  };
  return { session, consent, refresh };
};

const grantingSessions = async (
  client: PgliteClient,
  consentIds: readonly string[],
) =>
  (
    await client.query<{ id: string; granting_session_id: string | null }>(
      `SELECT id, granting_session_id FROM public.oauth_consent
       WHERE id = ANY($1) ORDER BY id`,
      [consentIds],
    )
  ).rows;

// timeout: without a CI snapshot, createTestPglite pushes the full schema first.
test("gives each grant the session its newest refresh token records, never replaces a recorded one, and converges", async () => {
  const client = await createTestPglite();
  const connection = connectionOver(client);
  try {
    const { session, consent, refresh } = await seed(client);
    const older = await session();
    const newer = await session();
    const recorded = await session();

    const fromRefresh = await consent("org_refreshed", null);
    await refresh("org_refreshed", older, "2026-01-01T00:00:00Z");
    await refresh("org_refreshed", newer, "2026-02-01T00:00:00Z");
    // A refresh token that names no session leaves its grant without one.
    const sessionless = await consent("org_sessionless", null);
    await refresh("org_sessionless", null, "2026-02-01T00:00:00Z");
    // A grant that recorded its session keeps it.
    const kept = await consent("org_kept", recorded);
    await refresh("org_kept", older, "2026-03-01T00:00:00Z");
    // A grant of no organization is not decided by an organization's policy.
    const unscoped = await consent(null, null);
    await refresh(null, older, "2026-03-01T00:00:00Z");
    const consents = [fromRefresh, sessionless, kept, unscoped];

    expect((await REPAIR.readCompletion(connection)).type).toBe("incomplete");
    expect(await REPAIR.repair(connection)).toEqual({ type: "complete" });
    expect(await REPAIR.readCompletion(connection)).toEqual({
      type: "complete",
    });
    const expected = [
      { id: fromRefresh, granting_session_id: newer },
      { id: sessionless, granting_session_id: null },
      { id: kept, granting_session_id: recorded },
      { id: unscoped, granting_session_id: null },
    ].toSorted((left, right) => (left.id < right.id ? -1 : 1));
    expect(await grantingSessions(client, consents)).toEqual(expected);

    // A retried run changes nothing.
    expect(await REPAIR.repair(connection)).toEqual({ type: "complete" });
    expect(await grantingSessions(client, consents)).toEqual(expected);
  } finally {
    await client.close();
  }
}, 120_000);
