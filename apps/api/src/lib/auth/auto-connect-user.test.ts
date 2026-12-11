import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, test } from "bun:test";

import {
  AUTO_CONNECT_CREATE_USER_PATH,
  createAutoConnectUserPlugin,
} from "@/api/lib/auth/auto-connect-user";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const authWithPlugin = () => {
  const database = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    baseURL: "http://localhost:3001",
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter(database),
    plugins: [createAutoConnectUserPlugin()],
  });
  return { auth, database };
};

describe("auto-connect account creation", () => {
  test("creates a verified account named after the address", async () => {
    const { auth, database } = authWithPlugin();
    const created = await auth.api.createAutoConnectUser({
      body: { email: "tereza.vlckova@harbrook.example" },
    });

    expect(created.email).toBe("tereza.vlckova@harbrook.example");
    expect(created.name).toBe("tereza.vlckova");
    expect(created.emailVerified).toBe(true);
    expect(database.user).toHaveLength(1);
  });

  test("is reachable only through the server API", async () => {
    const { auth, database } = authWithPlugin();
    const response = await sendAuthRequest(
      auth,
      new Request(
        `http://localhost:3001/api/auth${AUTO_CONNECT_CREATE_USER_PATH}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "tereza.vlckova@harbrook.example" }),
        },
      ),
    );

    expect(response.status).toBe(404);
    expect(database.user).toHaveLength(0);
  });
});
