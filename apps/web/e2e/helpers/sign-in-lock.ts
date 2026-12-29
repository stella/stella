import { panic, Result } from "better-result";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/node";

import { e2eEnv } from "./env";

/** Shorter than a test's own limit, so the error below is what ends the test. */
const SIGN_IN_LOCK_WAIT_MS = 20_000;

type Person = {
  apiOrigin: string;
  email: string;
};

const nameOf = ({ apiOrigin, email }: Person) =>
  `${new URL(apiOrigin).origin} ${email.trim().toLowerCase()}`;

const lockPathOf = (person: Person) =>
  path.join(
    tmpdir(),
    "stella-e2e-sign-in",
    `${sha256Hex(nameOf(person))}.lock`,
  );

/** Says who has the lock, for the error of a worker that waited too long. */
export const signInHolderPath = (person: Person) =>
  `${lockPathOf(person)}.holder`;

type SignInLockOptions<T> = Person & {
  run: () => Promise<T>;
  waitTimeoutMs?: number;
};

/**
 * A new code replaces the one before it. Workers that sign the same person in
 * on one server take turns, from asking for the code to using it. A worker
 * that dies gives its turn up.
 */
export const withSignInLock = async <T>({
  apiOrigin,
  email,
  run,
  waitTimeoutMs = SIGN_IN_LOCK_WAIT_MS,
}: SignInLockOptions<T>): Promise<T> => {
  const person = { apiOrigin, email };
  const holderPath = signInHolderPath(person);
  if (process.versions["bun"] === undefined) {
    return panic(
      "Signing in needs Bun for its lock: run the browser tests with `bun --bun`",
    );
  }
  // Loaded late, because Node lists these tests and cannot load `bun:sqlite`.
  const { withGenerationLock } =
    await import("@stll/scripts/src/generation-lock");
  const outcome = await withGenerationLock({
    lockPath: lockPathOf(person),
    waitTimeoutMs,
    run: async () => {
      await writeFile(
        holderPath,
        `worker ${e2eEnv.workerIndex ?? "none"}, process ${String(process.pid)}, since ${new Date().toISOString()}`,
      );
      try {
        return await run();
      } finally {
        await rm(holderPath, { force: true });
      }
    },
  });
  if (outcome.isOk()) {
    return outcome.value;
  }
  const { error } = outcome;
  if (error._tag === "GenerationLockTimeoutError") {
    // The holder takes the lock first and writes its name after.
    const holder = await Result.tryPromise(
      async () => await readFile(holderPath, "utf-8"),
    );
    return panic(
      `Waited ${String(waitTimeoutMs)} ms for the sign-in lock of ${nameOf(person)}, held by ${holder.unwrapOr("") || "an unknown holder"}`,
    );
  }
  throw error.cause;
};
