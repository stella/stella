import { betterAuth } from "better-auth";
import type { AuthContext } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor } from "better-auth/plugins";
import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createReviewAccountDatabaseHooks,
  createReviewAccountUserPlugin,
} from "@/api/lib/auth/review-account-plugin";
import { createSocialIdentityValidation } from "@/api/lib/auth/social-identity-policy";
import {
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import type { LogRecord } from "@/api/lib/observability/logger";
import {
  createReviewAccountAuthStore,
  createSecretLineReader,
  PASSWORD_PROMPT,
  provisionReviewAccount,
  readPasswordTwice,
  REPEAT_PASSWORD_PROMPT,
  REVIEW_PASSWORD_MIN_LENGTH,
  runReviewAccountCommand,
  setReviewAccountPassword,
} from "@/api/scripts/review-account.logic";
import type {
  PasswordSetRecorder,
  ReviewAccountStore,
} from "@/api/scripts/review-account.logic";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const reviewEmail = "review@example.test";
const organizationId = "org_review";
const config = { email: reviewEmail, organizationId };
const password = "fixture password that is long enough";
const nextPassword = "another fixture password, also long";

/** Both entries `set-password` reads, as a pipe supplies them. */
const twice = (value: string) => `${value}\n${value}\n`;

const chunks = (...parts: string[]): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    for (const part of parts) {
      yield new TextEncoder().encode(part);
    }
  },
});

type AccountsHalf = Pick<
  ReviewAccountStore,
  | "findUserIdByEmail"
  | "hasTwoFactorEnabled"
  | "createUser"
  | "setPassword"
  | "revokeVerifications"
>;

/**
 * Organizations and memberships in memory; accounts from `accountsFor`,
 * which receives the audit recorder the password change writes through.
 */
const createFakeStore = (
  accountsFor: (recordPasswordSet: PasswordSetRecorder) => AccountsHalf,
) => {
  const organizations = new Map<string, string[]>();
  // Membership roles by `<organization>:<user>`; owner unless set.
  const roles = new Map<string, string>();
  const writes: string[] = [];
  const acceptances = new Set<string>();
  const audits: Parameters<PasswordSetRecorder>[0][] = [];
  const accounts = accountsFor(async (event) => {
    writes.push("audit");
    audits.push(event);
  });
  const store: ReviewAccountStore = {
    ...accounts,
    createUser: async (email) => {
      writes.push("user");
      return await accounts.createUser(email);
    },
    organizationExists: async (id) => organizations.has(id),
    listMembers: async (id) =>
      (organizations.get(id) ?? []).map((userId) => ({
        userId,
        role: roles.get(`${id}:${userId}`) ?? "owner",
      })),
    listOrganizationIdsForUser: async (userId) =>
      [...organizations].flatMap(([id, members]) =>
        members.includes(userId) ? [id] : [],
      ),
    createOrganization: async ({ organizationId: id, ownerUserId }) => {
      writes.push("organization");
      organizations.set(id, [ownerUserId]);
    },
    addOwner: async ({ organizationId: id, userId }) => {
      writes.push("membership");
      organizations.set(id, [...(organizations.get(id) ?? []), userId]);
    },
    cancelPendingInvitations: async () => 0,
    promoteToOwner: async ({ organizationId: id, userId }) => {
      writes.push("promotion");
      roles.set(`${id}:${userId}`, "owner");
    },
    acceptProfessionalUse: async (userId) => {
      acceptances.add(userId);
    },
  };
  return { acceptances, audits, organizations, roles, store, writes };
};

const createMemoryAccounts = () => {
  const users = new Map<string, string>();
  const createUser = async (email: string) => {
    const id = `user_${users.size + 1}`;
    users.set(email, id);
    return id;
  };
  return {
    users,
    createUser,
    accounts: (recordPasswordSet: PasswordSetRecorder): AccountsHalf => ({
      findUserIdByEmail: async (email) => users.get(email) ?? null,
      hasTwoFactorEnabled: async () => false,
      createUser,
      setPassword: async ({ organizationId: id }) => {
        const counts = { sessionsRevoked: 0, verificationsRevoked: 0 };
        await recordPasswordSet({ organizationId: id, ...counts });
        return counts;
      },
      revokeVerifications: async () => 0,
    }),
  };
};

describe("review account provisioning", () => {
  test("creates the account, organization and owner once", async () => {
    const { accounts } = createMemoryAccounts();
    const { acceptances, organizations, store, writes } =
      createFakeStore(accounts);
    const first = await provisionReviewAccount({
      config,
      demoEmail: "limited@example.test",
      store,
    });
    expect(first).toEqual(
      Result.ok({
        outcome: "provisioned",
        user: "created",
        organization: "created",
        membership: "created",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );
    const second = await provisionReviewAccount({
      config: { ...config, email: " Review@Example.Test " },
      demoEmail: "limited@example.test",
      store,
    });
    expect(second).toEqual(
      Result.ok({
        outcome: "provisioned",
        user: "existing",
        organization: "existing",
        membership: "existing",
        verificationsRevoked: 0,
        invitationsCanceled: 0,
      }),
    );
    expect(writes).toEqual(["user", "organization"]);
    expect(organizations.get(organizationId)).toEqual(["user_1"]);
    expect(acceptances).toEqual(new Set(["user_1"]));
  });

  test("adds the owner to an existing empty organization", async () => {
    const { accounts } = createMemoryAccounts();
    const { organizations, store, writes } = createFakeStore(accounts);
    organizations.set(organizationId, []);
    const result = await provisionReviewAccount({
      config,
      demoEmail: undefined,
      store,
    });
    expect(result).toMatchObject({
      value: { organization: "existing", membership: "created" },
    });
    expect(writes).toEqual(["user", "membership"]);
  });

  test("promotes an existing sole member to owner", async () => {
    const { accounts, createUser } = createMemoryAccounts();
    const { organizations, roles, store, writes } = createFakeStore(accounts);
    const userId = await createUser(reviewEmail);
    organizations.set(organizationId, [userId]);
    roles.set(`${organizationId}:${userId}`, "member");
    // Until promoted, the account is not provisioned for a password.
    const early = await setReviewAccountPassword({
      config,
      demoEmail: undefined,
      password,
      store,
    });
    expect(Result.isError(early) && early.error.code).toBe("account-missing");
    const result = await provisionReviewAccount({
      config,
      demoEmail: undefined,
      store,
    });
    expect(result).toMatchObject({
      value: { organization: "existing", membership: "promoted" },
    });
    expect(writes).toEqual(["promotion"]);
    expect(roles.get(`${organizationId}:${userId}`)).toBe("owner");
    const later = await setReviewAccountPassword({
      config,
      demoEmail: undefined,
      password,
      store,
    });
    expect(Result.isOk(later)).toBe(true);
  });

  test("refuses an organization with other members and writes nothing", async () => {
    const { accounts } = createMemoryAccounts();
    const { organizations, store, writes } = createFakeStore(accounts);
    organizations.set(organizationId, ["user_someone_else"]);
    const result = await provisionReviewAccount({
      config,
      demoEmail: undefined,
      store,
    });
    expect(Result.isError(result) && result.error.code).toBe(
      "organization-has-other-members",
    );
    expect(writes).toEqual([]);
  });

  test("refuses an account that belongs to another organization", async () => {
    const { accounts, createUser } = createMemoryAccounts();
    const { organizations, store, writes } = createFakeStore(accounts);
    const userId = await createUser(reviewEmail);
    organizations.set("org_elsewhere", [userId]);
    for (const existing of [false, true]) {
      if (existing) {
        organizations.set(organizationId, [userId]);
      }
      const result = await provisionReviewAccount({
        config,
        demoEmail: undefined,
        store,
      });
      expect(Result.isError(result) && result.error.code).toBe(
        "account-in-other-organization",
      );
    }
    expect(writes).toEqual([]);
  });

  test("refuses the demo address and an incomplete configuration", async () => {
    const { accounts } = createMemoryAccounts();
    const { store, writes } = createFakeStore(accounts);
    const demo = await provisionReviewAccount({
      config,
      demoEmail: "REVIEW@example.test",
      store,
    });
    expect(Result.isError(demo) && demo.error.code).toBe("demo-account");
    for (const partial of [
      { email: undefined, organizationId },
      { email: reviewEmail, organizationId: undefined },
    ]) {
      const result = await provisionReviewAccount({
        config: partial,
        demoEmail: undefined,
        store,
      });
      expect(Result.isError(result) && result.error.code).toBe(
        "not-configured",
      );
    }
    expect(writes).toEqual([]);
  });
});

describe("reading the password", () => {
  test.each([
    ["both lines in one chunk", ["first line\nsecond line\n"]],
    ["a line split across chunks", ["first ", "line\nsec", "ond line\n"]],
    ["CRLF line ends", ["first line\r\nsecond line\r\n"]],
    ["CRLF split across chunks", ["first line\r", "\nsecond line\r", "\n"]],
    ["terminal Enter (CR)", ["first line\rsecond line\r"]],
    ["a last line without a line end", ["first line\nsecond line"]],
    ["trailing input", ["first line\nsecond line\nthird line\n"]],
  ])("reads successive lines from %s", async (_label, parts) => {
    const reader = createSecretLineReader(chunks(...parts));
    expect(await reader.readLine()).toEqual(Result.ok("first line"));
    expect(await reader.readLine()).toEqual(Result.ok("second line"));
  });

  test.each([
    ["no input", []],
    ["an empty line", ["\n"]],
    ["Ctrl-C", ["abc\u0003def\n"]],
    ["oversized input", ["x".repeat(5000)]],
  ])("refuses %s", async (_label, parts) => {
    const read = await createSecretLineReader(chunks(...parts)).readLine();
    expect(Result.isError(read) && read.error.code).toBe("password-unreadable");
  });

  test.each([
    ["after CR", "first line\r\r"],
    ["after LF", "first line\n\n"],
    ["after CRLF", "first line\r\n\r\n"],
  ])("refuses an empty second line %s", async (_label, input) => {
    const reader = createSecretLineReader(chunks(input));
    expect(await reader.readLine()).toEqual(Result.ok("first line"));
    const second = await reader.readLine();
    expect(Result.isError(second) && second.error.code).toBe(
      "password-unreadable",
    );
  });

  test("refuses input that is not UTF-8", async () => {
    const read = await createSecretLineReader({
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array([0x61, 0xff, 0x0a]);
      },
    }).readLine();
    expect(Result.isError(read) && read.error.code).toBe("password-unreadable");
  });

  test("keeps editing keys as typed, for the password rules to refuse", async () => {
    const typed = "abc\u007f\u0008\u001b[D\tdef\u0085";
    const reader = createSecretLineReader(chunks(`${typed}\r`));
    expect(await reader.readLine()).toEqual(Result.ok(typed));
  });

  test("keeps a leading byte order mark, for the password rules to refuse", async () => {
    const reader = createSecretLineReader(
      chunks("\ufefffirst line\n\ufeffsecond line\n"),
    );
    expect(await reader.readLine()).toEqual(Result.ok("\ufefffirst line"));
    expect(await reader.readLine()).toEqual(Result.ok("\ufeffsecond line"));
  });

  test("prompts for each entry and returns the password when both match", async () => {
    const prompts: string[] = [];
    const read = await readPasswordTwice({
      input: chunks(`${password}\r`, `${password}\r`),
      prompt: (label) => {
        prompts.push(label);
      },
    });
    expect(read).toEqual(Result.ok(password));
    expect(prompts).toEqual([PASSWORD_PROMPT, REPEAT_PASSWORD_PROMPT]);
  });

  test.each([
    [
      "differing entries",
      `${password}\n${nextPassword}\n`,
      "password-mismatch",
    ],
    ["input that ends after one line", `${password}\n`, "password-unreadable"],
    ["input with no line end at all", password, "password-unreadable"],
    [
      "an interrupted second entry",
      `${password}\n${password}\u0003`,
      "password-unreadable",
    ],
  ] as const)("refuses %s", async (_label, input, code) => {
    const prompts: string[] = [];
    const read = await readPasswordTwice({
      input: chunks(input),
      prompt: (label) => {
        prompts.push(label);
      },
    });
    expect(Result.isError(read) && read.error.code).toBe(code);
    expect(Result.isError(read) && read.error.message).not.toContain(password);
    expect(prompts).toEqual([PASSWORD_PROMPT, REPEAT_PASSWORD_PROMPT]);
  });

  test("closes the input once both entries are read", async () => {
    let closed = false;
    const input: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        try {
          yield new TextEncoder().encode(twice(password));
          yield new TextEncoder().encode("never read");
        } finally {
          closed = true;
        }
      },
    };
    expect(await readPasswordTwice({ input, prompt: () => undefined })).toEqual(
      Result.ok(password),
    );
    expect(closed).toBe(true);
  });
});

const createPasswordAuth = async ({
  failAuditWrite = false,
}: {
  /** The audit write fails after the credential writes ran. */
  failAuditWrite?: boolean;
} = {}) => {
  const validationSources: string[] = [];
  const reviewHooks = createReviewAccountDatabaseHooks(config, {
    findUserEmail: async () => await Promise.resolve(undefined),
  });
  // The production identity validation, so provisioning meets the same
  // Better Auth user validation as the deployed API.
  const validate = createSocialIdentityValidation({
    tenantId: undefined,
    requireMicrosoftVerifiedEmailClaim: true,
    warn: () => undefined,
  });
  const auth = betterAuth({
    baseURL: "http://localhost:3001",
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
      twoFactor: [],
    }),
    emailAndPassword: { enabled: true, disableSignUp: true },
    plugins: [
      twoFactor({ allowPasswordless: true }),
      createReviewAccountUserPlugin(config),
    ],
    databaseHooks: {
      user: {
        create: {
          // The production rule that keeps requests from creating the account.
          before: async (user, ctx) => {
            await reviewHooks.userCreateBefore(user, ctx);
            return undefined;
          },
        },
      },
    },
    user: {
      validateUserInfo: async (data, ctx) => {
        validationSources.push(data.source.method);
        return await validate(data, ctx);
      },
    },
  });
  const context = await auth.$context;
  const accounts = (recordPasswordSet: PasswordSetRecorder) =>
    createReviewAccountAuthStore(context, {
      createUser: async (email) =>
        (await auth.api.createReviewAccountUser({ body: { email } })).id,
      recordPasswordSet: async (event) => {
        await recordPasswordSet(event);
        if (failAuditWrite) {
          throw new Error("audit write failed");
        }
      },
    });
  return { auth, context, accounts, validationSources };
};

/** An account row that already exists before the command runs. */
const seedUser = async (
  adapter: Pick<AuthContext["adapter"], "create">,
  user: { email: string; name: string; emailVerified: boolean } & Record<
    string,
    unknown
  >,
) =>
  await adapter.create({
    model: "user",
    data: { ...user, createdAt: new Date(), updatedAt: new Date() },
  });

const signIn = async (
  auth: Awaited<ReturnType<typeof createPasswordAuth>>["auth"],
  candidate: string,
) =>
  await auth.api.signInEmail({
    body: { email: reviewEmail, password: candidate },
    asResponse: true,
  });

const runCommand = async ({
  argv,
  input,
  store,
}: {
  argv: string[];
  input: string;
  store: ReviewAccountStore;
}) => {
  const out: string[] = [];
  const err: string[] = [];
  const logs: LogRecord[] = [];
  setLogSinkForTesting((record) => {
    logs.push(record);
  });
  try {
    const code = await runReviewAccountCommand({
      argv,
      config,
      demoEmail: undefined,
      io: {
        stdin: () => chunks(input),
        prompt: () => undefined,
        writeOut: (line) => {
          out.push(line);
        },
        writeErr: (line) => {
          err.push(line);
        },
      },
      store: async () => store,
    });
    return { code, out, err, transcript: JSON.stringify([out, err, logs]) };
  } finally {
    resetLogSinkForTesting();
  }
};

describe("review account password command", () => {
  test("sets the password through Better Auth and ends existing sessions", async () => {
    const { auth, context, accounts } = await createPasswordAuth();
    const { audits, store } = createFakeStore(accounts);

    const provisioned = await runCommand({
      argv: ["provision"],
      input: "",
      store,
    });
    expect(provisioned.code).toBe(0);
    expect(audits).toEqual([]);

    const first = await runCommand({
      argv: ["set-password"],
      input: twice(password),
      store,
    });
    expect(first.out).toEqual([
      JSON.stringify({
        outcome: "password-set",
        sessionsRevoked: 0,
        verificationsRevoked: 0,
      }),
    ]);
    expect(audits).toEqual([
      { organizationId, sessionsRevoked: 0, verificationsRevoked: 0 },
    ]);
    expect(first.transcript).not.toContain(password);
    expect((await signIn(auth, password)).status).toBe(200);

    // Rotation: the open session ends, earlier reset tokens and emailed codes
    // are deleted, the new password works, the old one fails.
    const userId =
      (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
      "";
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await context.internalAdapter.createVerificationValue({
      identifier: "reset-password:earlier-token",
      value: userId,
      expiresAt,
    });
    await context.internalAdapter.createVerificationValue({
      identifier: `forget-password-otp-${reviewEmail}`,
      value: "123456:0",
      expiresAt,
    });
    // Codes of other accounts, including one whose address extends the
    // review address, and the review account's own sign-in code.
    const kept = [
      "sign-in-otp-member@example.test",
      `sign-in-otp-${reviewEmail}.extended`,
      `forget-password-otp-x${reviewEmail}`,
    ];
    for (const identifier of [`sign-in-otp-${reviewEmail}`, ...kept]) {
      await context.internalAdapter.createVerificationValue({
        identifier,
        value: "654321:0",
        expiresAt,
      });
    }
    const rotated = await runCommand({
      argv: ["set-password"],
      input: twice(nextPassword),
      store,
    });
    expect(rotated.out).toEqual([
      JSON.stringify({
        outcome: "password-set",
        sessionsRevoked: 1,
        verificationsRevoked: 3,
      }),
    ]);
    expect(rotated.transcript).not.toContain(nextPassword);
    expect(audits).toEqual([
      { organizationId, sessionsRevoked: 0, verificationsRevoked: 0 },
      { organizationId, sessionsRevoked: 1, verificationsRevoked: 3 },
    ]);
    expect(
      await context.internalAdapter.findVerificationValue(
        "reset-password:earlier-token",
      ),
    ).toBeNull();
    expect(
      await context.internalAdapter.findVerificationValue(
        `forget-password-otp-${reviewEmail}`,
      ),
    ).toBeNull();
    expect(
      await context.internalAdapter.findVerificationValue(
        `sign-in-otp-${reviewEmail}`,
      ),
    ).toBeNull();
    // Other accounts' codes are untouched, even where the address extends it.
    for (const identifier of kept) {
      expect(
        await context.internalAdapter.findVerificationValue(identifier),
      ).not.toBeNull();
    }
    expect(
      await context.internalAdapter.listSessions(
        (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
          "",
      ),
    ).toEqual([]);
    expect((await signIn(auth, password)).status).toBe(401);
    expect((await signIn(auth, nextPassword)).status).toBe(200);
    // Stored only as Better Auth's hash.
    const stored = (
      await context.internalAdapter.findAccounts(
        (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
          "",
      )
    ).find((account) => account.providerId === "credential")?.password;
    expect(stored).toBeDefined();
    expect(stored).not.toContain(nextPassword);
  });

  test("a failed audit write leaves the password, sessions and codes unchanged", async () => {
    const { auth, context, accounts } = await createPasswordAuth({
      failAuditWrite: true,
    });
    const { store } = createFakeStore(accounts);
    await runCommand({ argv: ["provision"], input: "", store });
    const userId =
      (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
      "";
    // An earlier password, set through Better Auth, with an open session.
    await context.internalAdapter.linkAccount({
      userId,
      providerId: "credential",
      accountId: userId,
      password: await context.password.hash(password),
    });
    expect((await signIn(auth, password)).status).toBe(200);
    await context.internalAdapter.createVerificationValue({
      identifier: "reset-password:earlier-token",
      value: userId,
      expiresAt: new Date("2100-01-01T00:00:00.000Z"),
    });
    const sessionsBefore = await context.internalAdapter.listSessions(userId);
    expect(sessionsBefore.length).toBe(1);

    const failed = runCommand({
      argv: ["set-password"],
      input: twice(nextPassword),
      store,
    });
    expect(await rejectionOf(failed)).toHaveProperty(
      "message",
      "audit write failed",
    );
    expect(
      (await context.internalAdapter.listSessions(userId)).map(
        (session) => session.id,
      ),
    ).toEqual(sessionsBefore.map((session) => session.id));
    expect(
      await context.internalAdapter.findVerificationValue(
        "reset-password:earlier-token",
      ),
    ).not.toBeNull();
    expect((await signIn(auth, nextPassword)).status).toBe(401);
    expect((await signIn(auth, password)).status).toBe(200);
  });

  test("refuses a short password without repeating it", async () => {
    const { accounts } = await createPasswordAuth();
    const { store } = createFakeStore(accounts);
    await runCommand({ argv: ["provision"], input: "", store });
    const short = "x".repeat(REVIEW_PASSWORD_MIN_LENGTH - 1);
    const result = await runCommand({
      argv: ["set-password"],
      input: twice(short),
      store,
    });
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err.join("")).toContain('"code":"password-too-short"');
    expect(result.transcript).not.toContain(short);
  });

  test("refuses a password given as an argument and before provisioning", async () => {
    const { accounts } = await createPasswordAuth();
    const { store, writes } = createFakeStore(accounts);
    const asArgument = await runCommand({
      argv: ["set-password", password],
      input: "",
      store,
    });
    expect(asArgument.code).toBe(2);
    expect(asArgument.transcript).not.toContain(password);

    const missing = await runCommand({
      argv: ["set-password"],
      input: twice(password),
      store,
    });
    expect(missing.code).toBe(1);
    expect(missing.err.join("")).toContain('"code":"account-missing"');
    expect(missing.transcript).not.toContain(password);
    expect(writes).toEqual([]);
  });

  test("refuses an account with two-factor authentication enabled", async () => {
    const { context, accounts } = await createPasswordAuth();
    const { store, writes } = createFakeStore(accounts);
    // An account already enrolled before it was chosen as the review account.
    await seedUser(context.adapter, {
      email: reviewEmail,
      name: "Enrolled",
      emailVerified: true,
      twoFactorEnabled: true,
    });
    for (const argv of [["provision"], ["set-password"]]) {
      const result = await runCommand({
        argv,
        input: twice(password),
        store,
      });
      expect(result.code).toBe(1);
      expect(result.err.join("")).toContain('"code":"two-factor-enabled"');
      expect(result.transcript).not.toContain(password);
    }
    expect(writes).toEqual([]);
    const userId =
      (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
      "";
    expect(
      (await context.internalAdapter.findAccounts(userId)).some(
        (account) => account.providerId === "credential",
      ),
    ).toBe(false);
  });

  test("refuses to set the password of an account that belongs elsewhere", async () => {
    const { auth, context, accounts } = await createPasswordAuth();
    const { organizations, store } = createFakeStore(accounts);
    await runCommand({ argv: ["provision"], input: "", store });
    await runCommand({
      argv: ["set-password"],
      input: twice(password),
      store,
    });
    expect((await signIn(auth, password)).status).toBe(200);
    const userId =
      (await context.internalAdapter.findUserByEmail(reviewEmail))?.user.id ??
      "";
    const sessionsBefore = await context.internalAdapter.listSessions(userId);
    expect(sessionsBefore.length).toBe(1);

    // The account later joined another organization.
    organizations.set("org_elsewhere", [userId]);
    const refused = await runCommand({
      argv: ["set-password"],
      input: twice(nextPassword),
      store,
    });
    expect(refused.code).toBe(1);
    expect(refused.err.join("")).toContain(
      '"code":"account-in-other-organization"',
    );
    expect(refused.transcript).not.toContain(nextPassword);
    expect(
      (await context.internalAdapter.listSessions(userId)).map(
        (session) => session.id,
      ),
    ).toEqual(sessionsBefore.map((session) => session.id));
    expect((await signIn(auth, nextPassword)).status).toBe(401);
    expect((await signIn(auth, password)).status).toBe(200);
  });

  test("refuses to set the password before the account is provisioned", async () => {
    const { context, accounts } = await createPasswordAuth();
    const { store } = createFakeStore(accounts);
    // The account exists but is not yet the organization's owner.
    await seedUser(context.adapter, {
      email: reviewEmail,
      name: "Existing",
      emailVerified: true,
    });
    const result = await runCommand({
      argv: ["set-password"],
      input: twice(password),
      store,
    });
    expect(result.code).toBe(1);
    expect(result.err.join("")).toContain("run provision first");
  });
});

/**
 * A provisioned account whose password changes and audit events are
 * recorded in order, with the exact password each `setPassword` call
 * received.
 */
const createProvisionedStore = () => {
  const { users, accounts } = createMemoryAccounts();
  const steps: string[] = [];
  const passwords: string[] = [];
  const fake = createFakeStore((recordPasswordSet) => ({
    ...accounts(recordPasswordSet),
    setPassword: async ({ password: value, organizationId: id }) => {
      steps.push("password");
      passwords.push(value);
      const counts = { sessionsRevoked: 2, verificationsRevoked: 3 };
      await recordPasswordSet({ organizationId: id, ...counts });
      return counts;
    },
  }));
  users.set(reviewEmail, "user_review");
  fake.organizations.set(organizationId, ["user_review"]);
  return { ...fake, steps, passwords };
};

describe("review account password rules", () => {
  // Bytes a terminal in raw mode delivers for editing keys, and a C1 control.
  const controls = [
    ["Backspace (DEL)", "\u007f"],
    ["Backspace (BS)", "\u0008"],
    ["an arrow key (escape sequence)", "\u001b[D"],
    ["Ctrl-U", "\u0015"],
    ["Tab", "\t"],
    ["a C1 control", "\u0085"],
  ] as const;

  test.each(controls)(
    "the command refuses %s typed into the entry and writes nothing",
    async (_label, control) => {
      const { audits, steps, store, writes } = createProvisionedStore();
      const typed = `${password}${control}${password}`;
      // CR-terminated, as a terminal in raw mode sends Enter.
      const result = await runCommand({
        argv: ["set-password"],
        input: `${typed}\r${typed}\r`,
        store,
      });
      expect(result.code).toBe(1);
      expect(result.out).toEqual([]);
      expect(result.err.join("")).toContain(
        '"code":"password-forbidden-character"',
      );
      expect(result.transcript).not.toContain(password);
      expect(steps).toEqual([]);
      expect(writes).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  test.each([
    ["the first", `${password}\u007fx\r${password}\r`, [PASSWORD_PROMPT]],
    [
      "the second",
      `${password}\r${password}\u007fx\r`,
      [PASSWORD_PROMPT, REPEAT_PASSWORD_PROMPT],
    ],
  ] as const)(
    "names an editing key used only in %s entry instead of a mismatch",
    async (_label, input, expectedPrompts) => {
      const prompts: string[] = [];
      const read = await readPasswordTwice({
        input: chunks(input),
        prompt: (label) => {
          prompts.push(label);
        },
      });
      expect(Result.isError(read) && read.error.code).toBe(
        "password-forbidden-character",
      );
      expect(prompts).toEqual([...expectedPrompts]);

      const { audits, store, writes } = createProvisionedStore();
      const result = await runCommand({ argv: ["set-password"], input, store });
      expect(result.code).toBe(1);
      expect(result.err.join("")).toContain(
        '"code":"password-forbidden-character"',
      );
      expect(writes).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  // Format characters no one can see in the entry or reliably type again.
  const invisible = [
    ["a byte order mark", "\ufeff"],
    ["a zero-width space", "\u200b"],
    ["a zero-width joiner", "\u200d"],
    ["a right-to-left mark", "\u200f"],
    ["a soft hyphen", "\u00ad"],
  ] as const;

  test.each(invisible)(
    "the command refuses %s inside the entry and writes nothing",
    async (_label, character) => {
      const { audits, steps, store, writes } = createProvisionedStore();
      const typed = `${password}${character}${password}`;
      const result = await runCommand({
        argv: ["set-password"],
        input: twice(typed),
        store,
      });
      expect(result.code).toBe(1);
      expect(result.out).toEqual([]);
      expect(result.err.join("")).toContain(
        '"code":"password-forbidden-character"',
      );
      expect(result.transcript).not.toContain(password);
      expect(steps).toEqual([]);
      expect(writes).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  test.each([
    ["the first entry", `\ufeff${password}\n${password}\n`],
    ["both entries", `\ufeff${password}\n\ufeff${password}\n`],
    [
      "both entries ended by a terminal Enter (CR)",
      `\ufeff${password}\r\ufeff${password}\r`,
    ],
  ])(
    "refuses a byte order mark leading %s instead of dropping it",
    async (_label, input) => {
      const { audits, steps, store, writes } = createProvisionedStore();
      const result = await runCommand({ argv: ["set-password"], input, store });
      expect(result.code).toBe(1);
      expect(result.err.join("")).toContain(
        '"code":"password-forbidden-character"',
      );
      expect(result.transcript).not.toContain(password);
      expect(steps).toEqual([]);
      expect(writes).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  test.each([
    ...invisible.map(
      ([label, character]) =>
        [label, `${password}${character}${password}`] as const,
    ),
    ["a leading byte order mark", `\ufeff${password}`] as const,
  ])("the password operation itself refuses %s", async (_label, entry) => {
    const { steps, store, writes } = createProvisionedStore();
    const result = await setReviewAccountPassword({
      config,
      demoEmail: undefined,
      password: entry,
      store,
    });
    expect(Result.isError(result) && result.error.code).toBe(
      "password-forbidden-character",
    );
    expect(steps).toEqual([]);
    expect(writes).toEqual([]);
  });

  test.each(controls)(
    "every caller of the password operation is refused %s",
    async (_label, control) => {
      const { steps, store, writes } = createProvisionedStore();
      const result = await setReviewAccountPassword({
        config,
        demoEmail: undefined,
        password: `${password}${control}`,
        store,
      });
      expect(Result.isError(result) && result.error.code).toBe(
        "password-forbidden-character",
      );
      expect(steps).toEqual([]);
      expect(writes).toEqual([]);
    },
  );

  test.each([
    ["a leading space", ` ${password}`],
    ["a trailing space", `${password} `],
    ["a trailing no-break space", `${password} `],
  ])("refuses %s and writes nothing", async (_label, entry) => {
    const { audits, steps, store, writes } = createProvisionedStore();
    const result = await runCommand({
      argv: ["set-password"],
      input: twice(entry),
      store,
    });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.err.join(""))).toEqual({
      outcome: "refused",
      code: "password-edge-whitespace",
      message: "The password must not start or end with a space.",
    });
    expect(result.transcript).not.toContain(password);
    expect(steps).toEqual([]);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  test("keeps inner spaces and other printable characters", async () => {
    const { passwords, store } = createProvisionedStore();
    const entry = "inner spaces, ünïcödé and 符号 stay";
    const result = await runCommand({
      argv: ["set-password"],
      input: twice(entry),
      store,
    });
    expect(result.code).toBe(0);
    expect(passwords).toEqual([entry]);
  });

  test("refuses differing entries and writes nothing", async () => {
    const { audits, steps, store, writes } = createProvisionedStore();
    const result = await runCommand({
      argv: ["set-password"],
      input: `${password}\n${nextPassword}\n`,
      store,
    });
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(JSON.parse(result.err.join(""))).toEqual({
      outcome: "refused",
      code: "password-mismatch",
      message: "The two entries differ; nothing was changed.",
    });
    expect(result.transcript).not.toContain(password);
    expect(result.transcript).not.toContain(nextPassword);
    expect(steps).toEqual([]);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  test("refuses a pipe that ends after one entry and writes nothing", async () => {
    const { audits, steps, store, writes } = createProvisionedStore();
    const result = await runCommand({
      argv: ["set-password"],
      input: `${password}\n`,
      store,
    });
    expect(result.code).toBe(1);
    expect(result.err.join("")).toContain('"code":"password-unreadable"');
    expect(result.transcript).not.toContain(password);
    expect(steps).toEqual([]);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  test("sets the exact password once and records one audit event", async () => {
    const { audits, steps, passwords, store, writes } =
      createProvisionedStore();
    const result = await runCommand({
      argv: ["set-password"],
      input: `${password}\r\n${password}\r\n`,
      store,
    });
    expect(result.code).toBe(0);
    expect(result.out).toEqual([
      JSON.stringify({
        outcome: "password-set",
        sessionsRevoked: 2,
        verificationsRevoked: 3,
      }),
    ]);
    expect(passwords).toEqual([password]);
    // One password change, whose audit carries counts only.
    expect(steps).toEqual(["password"]);
    expect(writes).toEqual(["audit"]);
    expect(audits).toEqual([
      { organizationId, sessionsRevoked: 2, verificationsRevoked: 3 },
    ]);
    expect(result.transcript).not.toContain(password);
  });
});

describe("review account creation under user validation", () => {
  test("provisions through the configured validation as an admin source", async () => {
    const { context, validationSources, accounts } = await createPasswordAuth();
    const { store } = createFakeStore(accounts);

    const provisioned = await runCommand({
      argv: ["provision"],
      input: "",
      store,
    });

    expect(provisioned.code).toBe(0);
    expect(validationSources).toEqual(["admin"]);
    expect(
      (await context.internalAdapter.findUserByEmail(reviewEmail))?.user,
    ).toMatchObject({ email: reviewEmail, emailVerified: true });
  });

  test("is not reachable over HTTP", async () => {
    const { auth, context } = await createPasswordAuth();

    const response = await sendAuthRequest(
      auth,
      new Request("http://localhost:3001/api/auth/review-account/create-user", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: reviewEmail }),
      }),
    );

    expect(response.status).toBe(404);
    expect(
      await context.internalAdapter.findUserByEmail(reviewEmail),
    ).toBeNull();
  });

  test("creates only the configured review account", async () => {
    const { auth, context } = await createPasswordAuth();

    const refusal = await rejectionOf(
      auth.api.createReviewAccountUser({
        body: { email: "other@example.test" },
      }),
    );

    expect(refusal).toMatchObject({
      body: { code: "account_access_unavailable" },
    });
    expect(
      await context.internalAdapter.findUserByEmail("other@example.test"),
    ).toBeNull();
  });

  test("still refuses user creation outside an endpoint context", async () => {
    const { context, validationSources } = await createPasswordAuth();

    const refusal = await rejectionOf(
      context.internalAdapter.createUser(
        { email: "other@example.test", name: "Other", emailVerified: true },
        { method: "admin" },
      ),
    );

    expect(refusal).toMatchObject({
      body: { code: "validation_context_missing" },
    });
    expect(validationSources).toEqual([]);
    expect(
      await context.internalAdapter.findUserByEmail("other@example.test"),
    ).toBeNull();
  });
});
