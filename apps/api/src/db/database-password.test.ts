import { Result } from "better-result";
import { SQL } from "bun";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  ACCEPTED_PASSWORD_MS,
  createDatabasePasswords,
  createDatabasePasswordSource,
  DatabasePasswordError,
  PASSWORD_WAIT_LIMIT_MS,
} from "@/api/db/database-password";
import { AwsRequestError } from "@/api/lib/aws/sigv4";
import { getPgErrorCode, PG_ERROR } from "@/api/lib/pg-error";

type World = {
  accepts: string;
  stored: Record<"AWSCURRENT" | "AWSPENDING", string | undefined>;
  isUnreachable?: boolean;
  /** The one login the database does not answer. */
  isSilentAtLogin?: number;
  /** The login from which on the first password works again. */
  databaseReturnsAtLogin?: number;
  /** The secret read from which on the store names the accepted password. */
  storeFollowsAtRead?: number;
};

const LOGIN_MS = 5;
const REFUSAL = new SQL.PostgresError("password refused", {
  code: "ERR_POSTGRES_SERVER_ERROR",
  errno: PG_ERROR.INVALID_PASSWORD,
});

/** A database and a secret store on a clock that only moves when used. */
const setUp = (world: World) => {
  let time = 0;
  const logins: string[] = [];
  let reads = 0;
  const source = createDatabasePasswordSource({
    initial: "first",
    readSecret: async (stage) => {
      reads += 1;
      if (reads === world.storeFollowsAtRead) {
        world.stored.AWSCURRENT = world.accepts;
      }
      return await Promise.resolve(Result.ok(world.stored[stage]));
    },
    logIn: async (password) => {
      logins.push(password);
      time += LOGIN_MS;
      if (logins.length === world.databaseReturnsAtLogin) {
        world.accepts = "first";
      }
      if (world.isUnreachable || logins.length === world.isSilentAtLogin) {
        return await Promise.resolve({ type: "undecided" });
      }
      return await Promise.resolve(
        password === world.accepts
          ? { type: "accepted" }
          : { type: "refused", refusal: REFUSAL },
      );
    },
    now: () => time,
    sleep: async (milliseconds) => {
      time += milliseconds;
      await Promise.resolve();
    },
  });
  return {
    source,
    logins,
    reads: () => reads,
    now: () => time,
    pass: (milliseconds: number) => {
      time += milliseconds;
    },
  };
};

const stable = (): World => ({
  accepts: "first",
  stored: { AWSCURRENT: "first", AWSPENDING: undefined },
});

describe("database password source", () => {
  test("connections that open together share one login and read no secret", async () => {
    const { source, logins, reads } = setUp(stable());

    const handedOut = await Promise.all(Array.from({ length: 8 }, source));

    expect(new Set(handedOut)).toEqual(new Set(["first"]));
    expect(logins).toEqual(["first"]);
    expect(reads()).toBe(0);
  });

  test("an accepted password counts for a second, then is tried again", async () => {
    const { source, logins, pass } = setUp(stable());

    await source();
    pass(ACCEPTED_PASSWORD_MS - 1);
    await source();
    expect(logins).toHaveLength(1);
    pass(1);
    await source();
    expect(logins).toHaveLength(2);
  });

  test("takes the stored password once the known one is refused", async () => {
    const world = stable();
    const { source, pass } = setUp(world);
    await source();
    world.accepts = "second";
    world.stored.AWSCURRENT = "second";
    pass(ACCEPTED_PASSWORD_MS);

    expect(await source()).toBe("second");
  });

  test("takes the prepared password while the store still names the earlier one", async () => {
    const { source } = setUp({
      accepts: "second",
      stored: { AWSCURRENT: "first", AWSPENDING: "second" },
    });

    expect(await source()).toBe("second");
  });

  test("waits for a store that follows the database", async () => {
    const { source, now } = setUp({
      accepts: "second",
      stored: { AWSCURRENT: "first", AWSPENDING: undefined },
      storeFollowsAtRead: 7,
    });

    expect(await source()).toBe("second");
    expect(now()).toBeLessThan(PASSWORD_WAIT_LIMIT_MS);
  });

  test("keeps the known password when the database did not judge it", async () => {
    const { source, reads } = setUp({
      accepts: "second",
      stored: { AWSCURRENT: "second", AWSPENDING: undefined },
      isUnreachable: true,
    });

    expect(await source()).toBe("first");
    expect(reads()).toBe(0);
  });

  test("takes a change back while the store still names the new password", async () => {
    const world: World = {
      accepts: "neither",
      stored: { AWSCURRENT: "second", AWSPENDING: undefined },
      databaseReturnsAtLogin: 3,
    };
    const { source } = setUp(world);

    expect(await source()).toBe("first");
  });

  test("keeps looking when the database stops answering after a refusal", async () => {
    const { source, logins, now } = setUp({
      accepts: "second",
      stored: { AWSCURRENT: "second", AWSPENDING: undefined },
      isSilentAtLogin: 2,
    });

    expect(await source()).toBe("second");
    expect(logins).toEqual(["first", "second", "second"]);
    // A pause came before the repeat.
    expect(now()).toBeGreaterThan(logins.length * LOGIN_MS);
  });

  test("ends the wait at its limit, and the next connection searches again", async () => {
    const world: World = {
      accepts: "third",
      stored: { AWSCURRENT: "second", AWSPENDING: undefined },
    };
    const { source, logins, now } = setUp(world);

    const failure = await rejectionOf(source());
    expect(failure).toBeInstanceOf(DatabasePasswordError);
    // Retry and grading helpers read the refusal itself.
    expect(getPgErrorCode(failure)).toBe(PG_ERROR.INVALID_PASSWORD);
    expect(now()).toBeGreaterThanOrEqual(PASSWORD_WAIT_LIMIT_MS);
    expect(now()).toBeLessThan(PASSWORD_WAIT_LIMIT_MS + 1000);
    // Two passwords, tried again only after each pause.
    expect(logins.length).toBeLessThan(40);

    world.stored.AWSCURRENT = "third";
    expect(await source()).toBe("third");
  });
});

describe("database passwords by client URL", () => {
  const env = {
    DB_HOST: "db.example",
    DB_NAME: "stella",
    DB_PASSWORD: "p@ss/1",
    DB_PASSWORD_SECRET_ARN:
      "arn:aws:secretsmanager:eu-west-1:123456789012:secret:db",
    DB_PORT: "5432",
    DB_USER: "appuser",
  };
  const accept = async () =>
    await Promise.resolve({ type: "accepted" } as const);
  const refuse = { type: "refused", refusal: REFUSAL } as const;
  const answer = (document: unknown) => ({
    body: new TextEncoder().encode(
      JSON.stringify({ SecretString: JSON.stringify(document) }),
    ).buffer,
    headers: new Headers(),
    ok: true,
    status: 200,
  });

  test("leaves every client alone without the setting", () => {
    const passwordFor = createDatabasePasswords({
      env: { ...env, DB_PASSWORD_SECRET_ARN: undefined },
      logIn: accept,
    });

    expect(passwordFor("postgres://appuser:x@db.example:5432/stella")).toBe(
      undefined,
    );
  });

  test.each([
    ["the same login", "postgres://appuser:x@db.example:5432/stella", true],
    ["another database", "postgres://appuser:x@db.example:5432/law", true],
    [
      "the same login without a port",
      "postgres://appuser:x@DB.example/stella",
      true,
    ],
    ["another login", "postgres://reader:x@db.example:5432/stella", false],
    ["another server", "postgres://appuser:x@law.example:5432/stella", false],
  ])("serves %s: %p %p", async (_, url, isServed) => {
    const passwordFor = createDatabasePasswords({ env, logIn: accept });

    expect(await passwordFor(url)?.()).toBe(isServed ? "p@ss/1" : undefined);
  });

  test("never tries the password of a secret that names another login", async () => {
    const tried = new Set<string>();
    let sent = 0;
    const passwordFor = createDatabasePasswords({
      env,
      logIn: async ({ password }) => {
        tried.add(password);
        // The change is taken back once the secret was read.
        return sent < 2 ? refuse : await accept();
      },
      send: async () => {
        sent += 1;
        return await Promise.resolve(
          Result.ok(answer({ username: "someone", password: "theirs" })),
        );
      },
    });

    await passwordFor("postgres://appuser:x@db.example:5432/stella")?.();

    expect(sent).toBeGreaterThanOrEqual(2);
    expect([...tried]).toEqual(["p@ss/1"]);
  });

  test("asks the region of the ARN for both stages, the present one first", async () => {
    const asked: string[] = [];
    const passwordFor = createDatabasePasswords({
      env,
      logIn: async ({ password }) =>
        password === "new" ? await accept() : refuse,
      send: async ({ url, body }) => {
        asked.push(`${String(url)} ${String(body)}`);
        return await Promise.resolve(
          Result.ok(answer({ username: "appuser", password: "new" })),
        );
      },
    });
    await passwordFor("postgres://appuser:x@db.example:5432/stella")?.();

    const address = "https://secretsmanager.eu-west-1.amazonaws.com/";
    expect(asked).toEqual(
      ["AWSCURRENT", "AWSPENDING"].map(
        (stage) =>
          `${address} ${JSON.stringify({ SecretId: env.DB_PASSWORD_SECRET_ARN, VersionStage: stage })}`,
      ),
    );
  });

  test("reads on while no change is prepared", async () => {
    const passwordFor = createDatabasePasswords({
      env,
      logIn: async ({ password }) =>
        password === "new" ? await accept() : refuse,
      send: async ({ body }) =>
        await Promise.resolve(
          String(body).includes("AWSPENDING")
            ? Result.err(
                new AwsRequestError({
                  reason: "http-error",
                  status: 400,
                  serviceCode: "ResourceNotFoundException",
                  message: "no such stage",
                }),
              )
            : Result.ok(answer({ username: "appuser", password: "new" })),
        ),
    });

    expect(
      await passwordFor("postgres://appuser:x@db.example:5432/stella")?.(),
    ).toBe("new");
  });
});
