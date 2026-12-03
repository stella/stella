/**
 * Usage:
 *   bun /app/review-account.js provision
 *   bun /app/review-account.js set-password      # password twice on standard input
 *
 * `provision` creates, idempotently, the restricted review account named by
 * APP_REVIEW_ACCOUNT_EMAIL, the organization APP_REVIEW_ORGANIZATION_ID, and
 * the account's single owner membership. `set-password` reads two lines from
 * standard input (never an argument or the environment): the password and
 * its repetition. It changes nothing unless both are identical and meet the
 * password rules, which refuse control characters (the prompt runs in raw
 * mode, so Backspace or an arrow key is stored rather than applied),
 * invisible formatting characters and leading or trailing whitespace. Then,
 * in one transaction, it stores the password through Better Auth's password
 * hashing, deletes the account's session rows (OAuth grants stay), deletes
 * outstanding reset tokens and emailed codes, and records an audit event in
 * the review organization. A browser holding a signed session cookie cache
 * is still accepted until that cache expires, at most
 * `SESSION_COOKIE_CACHE_MAX_AGE_SECONDS` (`lib/auth.ts`) later. On a terminal
 * each entry is prompted for without echo; a pipe supplies both lines. Only
 * fixed outcome words and counts are printed: `sessionsRevoked` is the number
 * of unexpired session rows deleted, `verificationsRevoked` the number of
 * reset tokens and codes deleted.
 */
import { runScriptWithErrorOutput } from "@stll/errors/script-error";

import { bindOwnerReviewAccountOrganizationStore } from "@/api/db/root";
import { PROFESSIONAL_USE_ACCEPTANCE_SOURCE } from "@/api/db/schema";
import { env } from "@/api/env";
import { getAuth } from "@/api/lib/auth";
import { recordAccountProfessionalUse } from "@/api/lib/auth/professional-use";
import { createReviewAccountOrganizationStore } from "@/api/lib/db/review-account-organization-store";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import {
  bindReviewAccountOrganizationStore,
  createReviewAccountAuthStore,
  runReviewAccountCommand,
} from "@/api/scripts/review-account.logic";
import type { ReviewAccountStore } from "@/api/scripts/review-account.logic";

const acceptProfessionalUse: ReviewAccountStore["acceptProfessionalUse"] =
  async (userId) => {
    const accepted = await recordAccountProfessionalUse({
      userId: brandPersistedUserId(userId),
      source: PROFESSIONAL_USE_ACCEPTANCE_SOURCE.operatorProvisioning,
    });
    if (accepted.isErr()) {
      throw accepted.error;
    }
  };

const createStore = async (): Promise<ReviewAccountStore> => {
  const { recordPasswordSet, ...organizations } =
    bindReviewAccountOrganizationStore(
      bindOwnerReviewAccountOrganizationStore(
        createReviewAccountOrganizationStore,
      ),
    );
  return {
    ...createReviewAccountAuthStore(await getAuth().$context, {
      createUser: async (email) =>
        (await getAuth().api.createReviewAccountUser({ body: { email } })).id,
      // Better Auth's adapter runs on this same owner connection, so the
      // audit event joins the transaction that changes the password.
      recordPasswordSet,
    }),
    ...organizations,
    acceptProfessionalUse,
  };
};

const isTerminal = process.stdin.isTTY;
let rawMode = false;
let prompted = false;

/** Leaves raw mode once; ends the prompt line the unechoed Enter left open. */
const restoreTerminal = () => {
  if (!rawMode) {
    return;
  }
  rawMode = false;
  process.stdin.setRawMode(false);
  process.stderr.write("\r\n");
};

const readStdin = (): AsyncIterable<Uint8Array> => {
  if (!isTerminal) {
    return process.stdin;
  }
  // On a terminal, raw mode keeps the typed password from being echoed. It
  // ends when the reader releases the input, before any database work, so a
  // later failure never leaves the terminal raw.
  process.stdin.setRawMode(true);
  rawMode = true;
  return (async function* () {
    try {
      yield* process.stdin;
    } finally {
      restoreTerminal();
    }
  })();
};

const prompt = (label: string) => {
  if (!isTerminal) {
    return;
  }
  // Raw mode echoes neither the Enter that ended the previous entry nor a
  // carriage return for a bare line feed.
  process.stderr.write(prompted ? `\r\n${label}` : label);
  prompted = true;
};

await runScriptWithErrorOutput(async () => {
  const exitCode = await runReviewAccountCommand({
    argv: process.argv.slice(2),
    config: {
      email: env.APP_REVIEW_ACCOUNT_EMAIL,
      organizationId: env.APP_REVIEW_ORGANIZATION_ID,
    },
    demoEmail: env.DEMO_ACCOUNT_EMAIL,
    io: {
      stdin: readStdin,
      prompt,
      writeOut: (line) => {
        process.stdout.write(`${line}\n`);
      },
      writeErr: (line) => {
        process.stderr.write(`${line}\n`);
      },
    },
    store: createStore,
  });
  if (rawMode) {
    process.stdin.setRawMode(false);
    process.stderr.write("\n");
  }
  process.exit(exitCode);
});
