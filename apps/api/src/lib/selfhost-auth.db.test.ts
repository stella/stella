import { afterAll, expect, setDefaultTimeout, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { account, user } from "@/api/db/auth-schema";
import { env } from "@/api/env";
import { createAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const testState = createTestState({ file: import.meta.path, config: env });
// timeout: migrates the in-process database and hashes passwords.
setDefaultTimeout(120_000);

const BOOTSTRAP_TOKEN = "bootstrap-token-of-at-least-32-characters";

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testState.setConfig("SELFHOST_LOCAL_PASSWORD_AUTH", true);
  testState.setConfig("SELFHOST_BOOTSTRAP_TOKEN", BOOTSTRAP_TOKEN);
  testDb = await initAgentAuthTestDb();
});

afterAll(releaseAgentAuthTestDb);

test("only the holder of the bootstrap token creates the first account, and only once", async () => {
  const auth = createAuth();
  const statusOf = async (path: string, body: object) =>
    (
      await sendAuthRequest(
        auth,
        new Request(getAuthEndpointUrl(path), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: new URL(env.FRONTEND_URL).origin,
          },
          body: JSON.stringify(body),
        }),
      )
    ).status;
  const signUp = async (email: string, token: object) =>
    await statusOf("sign-up/email", {
      email,
      name: "First account",
      password: "a long enough password",
      ...token,
    });
  const requestCode = async (type: string) =>
    await statusOf("email-otp/send-verification-otp", {
      email: "owner@example.test",
      type,
    });

  expect({
    codeForSignIn: await requestCode("sign-in"),
    codeForAddress: await requestCode("email-verification"),
    signInByCode: await statusOf("sign-in/email-otp", {
      email: "owner@example.test",
      otp: "000000",
    }),
    noToken: await signUp("owner@example.test", {}),
    emptyToken: await signUp("owner@example.test", { bootstrapToken: "" }),
    wrongToken: await signUp("owner@example.test", {
      bootstrapToken: `${BOOTSTRAP_TOKEN}x`,
    }),
  }).toEqual({
    codeForSignIn: 400,
    codeForAddress: 400,
    signInByCode: 400,
    noToken: 400,
    emptyToken: 400,
    wrongToken: 400,
  });
  expect(await testDb.$count(user)).toBe(0);

  expect(
    await signUp("owner@example.test", { bootstrapToken: BOOTSTRAP_TOKEN }),
  ).toBe(200);
  expect(await testDb.select({ email: user.email }).from(user)).toEqual([
    { email: "owner@example.test" },
  ]);

  // The token is spent, and the owner may now ask for sign-in codes.
  expect(
    await signUp("second@example.test", { bootstrapToken: BOOTSTRAP_TOKEN }),
  ).toBe(400);
  expect(await requestCode("sign-in")).toBe(200);
  expect(await testDb.$count(user)).toBe(1);

  // Two sign-ups that both found no account still meet this in the database.
  const [second] = await testDb
    .insert(user)
    .values({
      id: Bun.randomUUIDv7(),
      name: "Second account",
      email: "second@example.test",
      emailVerified: true,
    })
    .returning({ id: user.id });
  const passwordAccounts = testDb
    .insert(account)
    .values({
      id: Bun.randomUUIDv7(),
      accountId: "second",
      providerId: "credential",
      userId: second?.id ?? "",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    })
    .execute();
  expect(
    await passwordAccounts.then(
      () => null,
      (error: unknown) => error,
    ),
  ).toMatchObject({
    cause: { constraint: "account_credential_singleton_uidx" },
  });
});
