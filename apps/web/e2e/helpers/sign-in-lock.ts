import { panic } from "better-result";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { withGenerationLock } from "@stll/scripts/src/generation-lock";
import { sha256Hex } from "@stll/sha256/node";

import { e2eEnv } from "./env";

/** Shorter than a test's own limit, so the error below is what ends the test. */
const SIGN_IN_LOCK_WAIT_MS = 20_000;

type SignInLockOptions<T> = {
  apiOrigin: string;
  email: string;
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
  const person = `${new URL(apiOrigin).origin} ${email.trim().toLowerCase()}`;
  const lockPath = path.join(
    tmpdir(),
    "stella-e2e-sign-in",
    `${sha256Hex(person)}.lock`,
  );
  const holderPath = `${lockPath}.holder`;
  const outcome = await withGenerationLock({
    lockPath,
    waitTimeoutMs,
    run: async () => {
      await writeFile(
        holderPath,
        `worker ${e2eEnv.workerIndex ?? "none"}, process ${String(process.pid)}, since ${new Date().toISOString()}`,
      );
      return await run();
    },
  });
  if (outcome.isOk()) {
    return outcome.value;
  }
  const { error } = outcome;
  if (error._tag === "GenerationLockTimeoutError") {
    return panic(
      `Waited ${String(waitTimeoutMs)} ms for the sign-in lock of ${person}, held by ${await readFile(holderPath, "utf-8")}`,
    );
  }
  throw error.cause;
};
