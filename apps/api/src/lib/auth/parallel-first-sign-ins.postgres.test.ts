import { panic, Result } from "better-result";
import {
  afterEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { settledWithin } from "@stll/test-kit";

import { session, user, verification } from "@/api/db/auth-schema";
import { getAuth } from "@/api/lib/auth";
import { getAuthEndpointUrl } from "@/api/lib/auth/auth-paths";
import { readDevOtp } from "@/api/lib/dev-otp-store";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { sendAuthRequest } from "@/api/tests/helpers/auth-request";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

// timeout: each case signs a person in by email code against Postgres.
setDefaultTimeout(60_000);

type Auth = ReturnType<typeof getAuth>;

type RefusedReservation = { error: unknown };

/**
 * Passes every failed reservation of a verification id through `onRefused`
 * before its caller sees it. `fail` makes the next reservation fail with that
 * error instead of reaching the database.
 */
const watchReservations = async (
  auth: Auth,
  {
    fail,
    onRefused,
  }: {
    fail?: Error;
    onRefused?: (refused: RefusedReservation) => Promise<void>;
  },
) => {
  const { adapter } = await auth.$context;
  const create = adapter.create.bind(adapter);
  spyOn(adapter, "create").mockImplementation(
    async <T extends Record<string, unknown>, R = T>(
      args: Parameters<typeof create<T, R>>[0],
    ): Promise<R> => {
      if (args.model !== "verification" || args.forceAllowId !== true) {
        return await create<T, R>(args);
      }
      if (fail !== undefined) {
        throw fail;
      }
      const reserved = await Result.tryPromise({
        try: async () => await create<T, R>(args),
        catch: (cause) => cause,
      });
      if (reserved.isOk()) {
        return reserved.value;
      }
      await onRefused?.({ error: reserved.error });
      throw reserved.error;
    },
  );
};

/** Keeps a refused reservation from its caller until `resume`. */
const holdRefusedReservation = async (auth: Auth) => {
  const refused = Promise.withResolvers<undefined>();
  const resume = Promise.withResolvers<undefined>();
  await watchReservations(auth, {
    onRefused: async () => {
      refused.resolve(undefined);
      await resume.promise;
    },
  });
  return { refused: refused.promise, resume: () => resume.resolve(undefined) };
};

type UnconfirmedPerson = {
  auth: Auth;
  db: GatedTestDb;
  email: string;
  userId: string;
  /** The code of a new email to this person. */
  sendCode: () => Promise<string>;
  signIn: (otp: string) => Promise<Response>;
  sessionIds: () => Promise<string[]>;
};

/** A person who has an account whose address nothing has confirmed yet. */
const withUnconfirmedPerson = async (
  url: string,
  run: (
    person: UnconfirmedPerson,
    scope: { openDb: () => GatedTestDb },
  ) => Promise<void>,
) => {
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const auth = getAuth();
    const userId = Bun.randomUUIDv7();
    const email = `parallel-${userId}@example.test`;
    await db
      .insert(user)
      .values({ id: userId, email, name: "", emailVerified: false });
    try {
      await run(
        {
          auth,
          db,
          email,
          userId,
          sendCode: async () => {
            await auth.api.sendVerificationOTP({
              body: { email, type: "sign-in" },
            });
            return readDevOtp(email) ?? panic("The code was not kept");
          },
          signIn: async (otp) =>
            await sendAuthRequest(
              auth,
              new Request(getAuthEndpointUrl("sign-in/email-otp"), {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ email, otp }),
              }),
            ),
          sessionIds: async () =>
            (
              await db
                .select({ id: session.id })
                .from(session)
                .where(eq(session.userId, userId))
            ).map(({ id }) => id),
        },
        { openDb: () => openClient().db },
      );
    } finally {
      await db.delete(user).where(eq(user.id, userId));
    }
  });
};

type TwoSignIns = {
  first: Promise<Response>;
  second: Promise<Response>;
  /** The backend of the first sign-in, waiting for the account. */
  firstPid: number;
  /** Lets the first sign-in have the account. */
  releaseAccount: () => void;
  /** Lets the second go on after it was refused its turn. */
  resumeSecond: () => void;
};

/**
 * Two sign-ins with a valid code each: the first has taken its turn and waits
 * for the account, the second was just refused that turn and does not know it
 * yet.
 */
const withTwoSignIns = async (
  { auth, db, sendCode, signIn, userId }: UnconfirmedPerson,
  accountDb: GatedTestDb,
  run: (signIns: TwoSignIns) => Promise<void>,
) => {
  const held = Promise.withResolvers<number>();
  const release = Promise.withResolvers<undefined>();
  const holder = accountDb.transaction(async (tx) => {
    const [row] = await tx
      .select({ pid: sql<number>`pg_backend_pid()` })
      .from(user)
      .where(eq(user.id, userId))
      .for("no key update");
    held.resolve(row?.pid ?? panic("The person has no account"));
    await release.promise;
  });
  holder.catch(held.reject);
  const reservation = await holdRefusedReservation(auth);
  try {
    const holderPid = await held.promise;
    const first = signIn(await sendCode());
    const firstPid = await waitForExternalState({
      description: "the first sign-in waits for the account",
      intervalMs: 10,
      timeoutMs: 20_000,
      read: async () => {
        const [row] = await db.execute<{ pid: number }>(
          sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
        );
        return row?.pid;
      },
    });
    const second = signIn(await sendCode());
    await settledWithin(
      Promise.race([
        reservation.refused,
        second.then(() =>
          panic("The second sign-in was never refused its turn"),
        ),
      ]),
      {
        description: "the second sign-in is refused its turn",
        timeoutMs: 20_000,
      },
    );
    await run({
      first,
      second,
      firstPid,
      releaseAccount: () => release.resolve(undefined),
      resumeSecond: reservation.resume,
    });
  } finally {
    release.resolve(undefined);
    reservation.resume();
    await Promise.allSettled([holder]);
  }
};

afterEach(() => {
  mock.restore();
});

if (!runPostgresTests || !databaseUrl) {
  describe.skip("parallel first sign-ins of one account (postgres)", () => {
    test("set STELLA_RUN_POSTGRES_TESTS=true to run them", () => {});
  });
} else {
  describe("parallel first sign-ins of one account (postgres)", () => {
    test("answer the same, and the account is cleaned up once", async () => {
      await withUnconfirmedPerson(databaseUrl, async (person, { openDb }) => {
        const { internalAdapter } = await person.auth.$context;
        const cleanUps = spyOn(internalAdapter, "deleteUserSessions");
        await withTwoSignIns(person, openDb(), async (signIns) => {
          signIns.releaseAccount();
          expect((await signIns.first).status).toBe(200);
          const [firstSession] = await person.sessionIds();
          signIns.resumeSecond();
          expect((await signIns.second).status).toBe(200);

          const sessions = await person.sessionIds();
          expect(sessions).toHaveLength(2);
          expect(sessions).toContain(firstSession ?? panic("No first session"));
          expect(cleanUps).toHaveBeenCalledTimes(1);
        });
      });
    });

    test("a first one that ends before it confirms the address leaves the second refused, and a new code signs in", async () => {
      await withUnconfirmedPerson(databaseUrl, async (person, { openDb }) => {
        await withTwoSignIns(person, openDb(), async (signIns) => {
          await person.db.execute(
            sql`SELECT pg_cancel_backend(${signIns.firstPid})`,
          );
          expect((await signIns.first).status).toBe(500);
          signIns.releaseAccount();
          signIns.resumeSecond();
          const second = await signIns.second;
          expect(second.status).toBe(400);
          expect(await second.json()).toMatchObject({ code: "INVALID_OTP" });
          expect(await person.sessionIds()).toEqual([]);

          const later = await person.signIn(await person.sendCode());
          expect(later.status).toBe(200);
          expect(await person.sessionIds()).toHaveLength(1);
        });
      });
    });

    test("another failure of the same write is not taken for a parallel sign-in", async () => {
      await withUnconfirmedPerson(databaseUrl, async (person) => {
        const otp = await person.sendCode();
        await watchReservations(person.auth, {
          fail: Object.assign(new TypeError("Write failed"), {
            errno: "23505",
            constraint: "another_constraint",
          }),
        });
        expect((await person.signIn(otp)).status).toBe(500);
        expect(await person.sessionIds()).toEqual([]);
        expect(
          await person.db
            .select({ emailVerified: user.emailVerified })
            .from(user)
            .where(eq(user.id, person.userId)),
        ).toEqual([{ emailVerified: false }]);
      });
    });

    test("one code signs in once, however often it is sent at the same time", async () => {
      await withUnconfirmedPerson(databaseUrl, async (person) => {
        const otp = await person.sendCode();
        const answers = await Promise.all([
          person.signIn(otp),
          person.signIn(otp),
          person.signIn(otp),
        ]);
        expect(
          answers.map(({ status }) => status).toSorted((a, b) => a - b),
        ).toEqual([200, 400, 400]);
        expect(await person.sessionIds()).toHaveLength(1);
      });
    });

    test("a single-use marker stays used when its row is gone by the time it is refused, and another failure is not a refusal", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const auth = getAuth();
        const { internalAdapter } = await auth.$context;
        const identifier = `single-use:${Bun.randomUUIDv7()}`;
        const use = async () =>
          await internalAdapter.reserveVerificationValue({
            identifier,
            value: "used",
            expiresAt: new Date(8_640_000_000_000_000),
          });
        const remove = async () => {
          await db
            .delete(verification)
            .where(eq(verification.identifier, identifier));
        };
        try {
          expect(await use()).toBe(true);
          const failure = new TypeError("Write failed");
          await watchReservations(auth, { fail: failure });
          const failed = await Result.tryPromise({
            try: use,
            catch: (cause) => cause,
          });
          expect(failed.isErr() && failed.error).toBe(failure);
          mock.restore();

          await watchReservations(auth, { onRefused: remove });
          expect(await use()).toBe(false);
          expect(
            await db.$count(
              verification,
              eq(verification.identifier, identifier),
            ),
          ).toBe(0);
        } finally {
          await remove();
        }
      });
    });
  });
}
