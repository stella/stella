import {
  getCurrentAdapter,
  runWithTransaction,
} from "@better-auth/core/context";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { AuthContext, BetterAuthOptions } from "better-auth";
import { Result, TaggedError } from "better-result";

import type { createReviewAccountOrganizationStore } from "@/api/lib/db/review-account-organization-store";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import {
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";

/**
 * Operator commands for the restricted review account. The account and its
 * organization cannot be created through the product (the account policy
 * refuses it), so `provision` writes them directly, and `set-password` sets
 * the password from standard input, entered twice. Nothing secret is ever
 * printed: outcomes are fixed words and counts.
 */

export const REVIEW_PASSWORD_MIN_LENGTH = 16;
/** Better Auth's own maximum; a longer password could never sign in. */
export const REVIEW_PASSWORD_MAX_LENGTH = 128;
const STDIN_MAX_BYTES = 4096;

export class ReviewAccountCommandError extends TaggedError(
  "ReviewAccountCommandError",
)<{
  code:
    | "not-configured"
    | "demo-account"
    | "organization-has-other-members"
    | "account-in-other-organization"
    | "two-factor-enabled"
    | "account-missing"
    | "password-too-short"
    | "password-too-long"
    | "password-forbidden-character"
    | "password-edge-whitespace"
    | "password-mismatch"
    | "password-unreadable";
  message: string;
}> {}

type ReviewAccountConfig = {
  email: string | undefined;
  organizationId: string | undefined;
};

export type ReviewAccountStore = {
  findUserIdByEmail: (email: NormalizedEmail) => Promise<string | null>;
  hasTwoFactorEnabled: (userId: string) => Promise<boolean>;
  createUser: (email: string) => Promise<string>;
  organizationExists: (organizationId: string) => Promise<boolean>;
  listMembers: (
    organizationId: string,
  ) => Promise<{ userId: string; role: string }[]>;
  listOrganizationIdsForUser: (userId: string) => Promise<string[]>;
  /** Creates the organization with this user as its only owner. */
  createOrganization: (options: {
    organizationId: string;
    ownerUserId: string;
  }) => Promise<void>;
  addOwner: (options: {
    organizationId: string;
    userId: string;
  }) => Promise<void>;
  /** Cancels pending invitations into the organization; returns the count. */
  cancelPendingInvitations: (options: {
    organizationId: string;
    userId: string;
  }) => Promise<number>;
  /** Makes the account's existing membership the organization's owner. */
  promoteToOwner: (options: {
    organizationId: string;
    userId: string;
  }) => Promise<void>;
  /**
   * Stores the password hashed by Better Auth, ends the account's browser
   * sessions (OAuth grants are left alone), deletes its outstanding reset
   * tokens and emailed codes, and records the audit event with those counts,
   * all in one transaction: every write commits or none does.
   */
  setPassword: (options: {
    userId: string;
    email: string;
    organizationId: string;
    password: string;
  }) => Promise<PasswordSetCounts>;
  /** Deletes outstanding reset tokens and emailed codes for the account. */
  revokeVerifications: (options: {
    userId: string;
    email: string;
  }) => Promise<number>;
  /**
   * Records professional-use acceptance through the owning operation, with
   * the operator command's provenance rather than the account's.
   */
  acceptProfessionalUse: (userId: string) => Promise<void>;
};

type PasswordSetCounts = {
  sessionsRevoked: number;
  verificationsRevoked: number;
};

/**
 * Records in the organization's audit log that the operator set the
 * account's password, with what the change revoked. Never the password. It
 * writes on the Better Auth adapter transaction that changes the password.
 */
export type PasswordSetRecorder = (
  options: PasswordSetCounts & { organizationId: string },
) => Promise<void>;

/** The email-otp code types that name the account by its address alone. */
export const REVIEW_ACCOUNT_OTP_TYPES = [
  "sign-in",
  "email-verification",
  "forget-password",
] as const;

type AuthAccountStore = Pick<
  ReviewAccountStore,
  | "findUserIdByEmail"
  | "hasTwoFactorEnabled"
  | "createUser"
  | "setPassword"
  | "revokeVerifications"
>;

/**
 * The account half of the store, written through Better Auth itself. Reads
 * and writes go through the adapter of the Better Auth transaction in
 * progress, when there is one.
 */
export const createReviewAccountAuthStore = <Options extends BetterAuthOptions>(
  context: {
    adapter: DBAdapter<Options>;
    internalAdapter: AuthContext["internalAdapter"];
    password: Pick<AuthContext["password"], "hash">;
  },
  {
    createUser,
    recordPasswordSet,
  }: {
    /**
     * Creates the account through Better Auth's server-only provisioning
     * endpoint, where the configured user validation can run.
     */
    createUser: AuthAccountStore["createUser"];
    recordPasswordSet: PasswordSetRecorder;
  },
): AuthAccountStore => {
  // Reset and account-deletion tokens carry the user id as their value.
  // Email-verification and email-change links are signed tokens, not stored,
  // and are checked when redeemed. Emailed codes are keyed
  // exactly `<type>-otp-<email>` (better-auth email-otp `toOTPIdentifier`).
  // Change-email codes also name the new address, so they cannot be named
  // exactly; the account policy refuses every email change for this account.
  const revokeVerifications: AuthAccountStore["revokeVerifications"] = async ({
    userId,
    email,
  }) => {
    const adapter = await getCurrentAdapter(context.adapter);
    return (
      (await adapter.deleteMany({
        model: "verification",
        where: [{ field: "value", value: userId }],
      })) +
      (await adapter.deleteMany({
        model: "verification",
        where: [
          {
            field: "identifier",
            operator: "in",
            value: REVIEW_ACCOUNT_OTP_TYPES.map(
              (type) => `${type}-otp-${email}`,
            ),
          },
        ],
      }))
    );
  };
  return {
    findUserIdByEmail: async (email) =>
      (await context.internalAdapter.findUserByEmail(email))?.user.id ?? null,
    hasTwoFactorEnabled: async (userId) => {
      const user: unknown = await context.internalAdapter.findUserById(userId);
      return (
        typeof user === "object" &&
        user !== null &&
        Reflect.get(user, "twoFactorEnabled") === true
      );
    },
    createUser,
    setPassword: async ({ userId, email, organizationId, password }) => {
      // Hashed before the transaction opens, so no row lock waits on it.
      const hash = await context.password.hash(password);
      return await runWithTransaction(context.adapter, async () => {
        const accounts = await context.internalAdapter.findAccounts(userId);
        if (
          accounts.some(
            (account) =>
              account.providerId === "credential" &&
              account.accountId === userId,
          )
        ) {
          await context.internalAdapter.updatePassword(userId, hash);
        } else {
          await context.internalAdapter.linkAccount({
            userId,
            providerId: "credential",
            accountId: userId,
            password: hash,
          });
        }
        const sessionsRevoked = (
          await context.internalAdapter.listSessions(userId)
        ).length;
        await context.internalAdapter.deleteUserSessions(userId);
        // A reset token or code issued earlier must not undo this password.
        const verificationsRevoked = await revokeVerifications({
          userId,
          email,
        });
        await recordPasswordSet({
          organizationId,
          sessionsRevoked,
          verificationsRevoked,
        });
        return { sessionsRevoked, verificationsRevoked };
      });
    },
    revokeVerifications,
  };
};

type OrganizationStoreHalf = Pick<
  ReviewAccountStore,
  | "organizationExists"
  | "listMembers"
  | "listOrganizationIdsForUser"
  | "createOrganization"
  | "addOwner"
  | "promoteToOwner"
  | "cancelPendingInvitations"
> & { recordPasswordSet: PasswordSetRecorder };

/**
 * Adapts the owner-bound organization store to the command's plain ids. Ids
 * come from the validated environment and stored auth rows, so they are
 * branded here, at the command boundary.
 */
export const bindReviewAccountOrganizationStore = (
  organizations: ReturnType<typeof createReviewAccountOrganizationStore>,
): OrganizationStoreHalf => ({
  organizationExists: async (organizationId) =>
    await organizations.organizationExists(
      brandPersistedOrganizationId(organizationId),
    ),
  listMembers: async (organizationId) =>
    await organizations.listMembers(
      brandPersistedOrganizationId(organizationId),
    ),
  listOrganizationIdsForUser: async (userId) =>
    await organizations.listOrganizationIdsForUser(
      brandPersistedUserId(userId),
    ),
  createOrganization: async ({ organizationId, ownerUserId }) => {
    await organizations.createOrganization({
      organizationId: brandPersistedOrganizationId(organizationId),
      ownerUserId: brandPersistedUserId(ownerUserId),
    });
  },
  cancelPendingInvitations: async ({ organizationId, userId }) =>
    await organizations.cancelPendingInvitations({
      organizationId: brandPersistedOrganizationId(organizationId),
      userId: brandPersistedUserId(userId),
    }),
  promoteToOwner: async ({ organizationId, userId }) => {
    await organizations.promoteToOwner({
      organizationId: brandPersistedOrganizationId(organizationId),
      userId: brandPersistedUserId(userId),
    });
  },
  addOwner: async ({ organizationId, userId }) => {
    await organizations.addOwner({
      organizationId: brandPersistedOrganizationId(organizationId),
      userId: brandPersistedUserId(userId),
    });
  },
  recordPasswordSet: async ({
    organizationId,
    sessionsRevoked,
    verificationsRevoked,
  }) => {
    await organizations.recordPasswordSet({
      organizationId: brandPersistedOrganizationId(organizationId),
      sessionsRevoked,
      verificationsRevoked,
    });
  },
});

const refuse = (code: ReviewAccountCommandError["code"], message: string) =>
  Result.err(new ReviewAccountCommandError({ code, message }));

type ReviewAccountState = {
  email: string;
  organizationId: string;
  /** The account, when it exists. */
  userId: string | null;
  /** The organization's members, when the organization exists. */
  members: { userId: string; role: string }[] | null;
};

/**
 * The one precondition both commands share: the configured address may be,
 * or already is, the restricted review account. It is not the demo account,
 * has no second factor, belongs to no other organization, and the configured
 * organization holds no one else. With `provisioned`, the account must also
 * exist and be the organization's sole member already. Runs before any write.
 */
export const checkReviewAccountPreconditions = async ({
  config,
  demoEmail,
  provisioned,
  store,
}: {
  config: ReviewAccountConfig;
  demoEmail: string | undefined;
  provisioned: boolean;
  store: ReviewAccountStore;
}): Promise<Result<ReviewAccountState, ReviewAccountCommandError>> => {
  if (config.email === undefined || config.organizationId === undefined) {
    return refuse(
      "not-configured",
      "Set APP_REVIEW_ACCOUNT_EMAIL and APP_REVIEW_ORGANIZATION_ID first.",
    );
  }
  const email = normalizeEmail(config.email);
  const { organizationId } = config;
  if (demoEmail !== undefined && normalizeEmail(demoEmail) === email) {
    return refuse(
      "demo-account",
      "The review account must not be the demo account.",
    );
  }
  const userId = await store.findUserIdByEmail(email);
  const members = (await store.organizationExists(organizationId))
    ? await store.listMembers(organizationId)
    : null;
  if (userId !== null && (await store.hasTwoFactorEnabled(userId))) {
    return refuse(
      "two-factor-enabled",
      "The account has two-factor authentication enabled; the review account must not. Disable it through the owner path first, or configure another address.",
    );
  }
  const otherOrganizations =
    userId === null
      ? []
      : (await store.listOrganizationIdsForUser(userId)).filter(
          (id) => id !== organizationId,
        );
  if (otherOrganizations.length > 0) {
    return refuse(
      "account-in-other-organization",
      "The account belongs to another organization; the review account may belong to its own organization only.",
    );
  }
  if (members?.some((entry) => entry.userId !== userId) === true) {
    return refuse(
      "organization-has-other-members",
      "The configured organization has other members; it must hold only the review account.",
    );
  }
  const isOwner =
    members?.some(
      (entry) => entry.userId === userId && entry.role === "owner",
    ) === true;
  if (provisioned && (userId === null || !isOwner)) {
    return refuse(
      "account-missing",
      "The review account is not provisioned as its organization's owner; run provision first.",
    );
  }
  return Result.ok({ email, organizationId, userId, members });
};

const membershipOutcome = (
  membership: { role: string } | undefined,
): "created" | "existing" | "promoted" => {
  if (membership === undefined) {
    return "created";
  }
  return membership.role === "owner" ? "existing" : "promoted";
};

type ProvisionOutcome = {
  outcome: "provisioned";
  user: "created" | "existing";
  organization: "created" | "existing";
  membership: "created" | "existing" | "promoted";
  verificationsRevoked: number;
  invitationsCanceled: number;
};

export const provisionReviewAccount = async ({
  config,
  demoEmail,
  store,
}: {
  config: ReviewAccountConfig;
  demoEmail: string | undefined;
  store: ReviewAccountStore;
}): Promise<Result<ProvisionOutcome, ReviewAccountCommandError>> => {
  const checked = await checkReviewAccountPreconditions({
    config,
    demoEmail,
    provisioned: false,
    store,
  });
  if (Result.isError(checked)) {
    return checked;
  }
  const { email, organizationId, members } = checked.value;
  const existingUserId = checked.value.userId;
  const userId = existingUserId ?? (await store.createUser(email));
  // Tokens and codes issued before the account was restricted must not be
  // redeemable afterwards.
  const verificationsRevoked =
    existingUserId === null
      ? 0
      : await store.revokeVerifications({ userId, email });
  if (members === null) {
    await store.createOrganization({ organizationId, ownerUserId: userId });
    await store.acceptProfessionalUse(userId);
    return Result.ok({
      outcome: "provisioned",
      user: existingUserId === null ? "created" : "existing",
      organization: "created",
      membership: "created",
      verificationsRevoked,
      invitationsCanceled: 0,
    });
  }
  // The organization holds no one else (checked above), so the account is
  // either missing, its owner, or a member promoted to owner here.
  // An invitation issued before the organization was the review account's
  // must not let anyone else in.
  const invitationsCanceled = await store.cancelPendingInvitations({
    organizationId,
    userId,
  });
  const membership = members.find((entry) => entry.userId === userId);
  if (membership === undefined) {
    await store.addOwner({ organizationId, userId });
  } else if (membership.role !== "owner") {
    await store.promoteToOwner({ organizationId, userId });
  }
  await store.acceptProfessionalUse(userId);
  return Result.ok({
    outcome: "provisioned",
    user: existingUserId === null ? "created" : "existing",
    organization: "existing",
    membership: membershipOutcome(membership),
    verificationsRevoked,
    invitationsCanceled,
  });
};

/**
 * Any C0 control, DEL or C1 control (a terminal in raw mode applies none of
 * the editing keys, Backspace, arrows, Tab or Ctrl-U, so they arrive as these
 * characters rather than being applied), and any invisible format character:
 * a byte order mark, zero-width space or joiner, or bidirectional mark, which
 * no one can see in the entry or reliably type again at sign-in.
 */
const CONTROL_OR_FORMAT_CHARACTER = /[\p{Cc}\p{Cf}]/u;

const checkNoControlCharacter = (
  entry: string,
): Result<void, ReviewAccountCommandError> =>
  CONTROL_OR_FORMAT_CHARACTER.test(entry)
    ? refuse(
        "password-forbidden-character",
        "The password contained a control or invisible formatting character, such as Backspace or an arrow key (which this prompt stores instead of applying), a zero-width space, or a byte order mark at the start of a file. Enter it again without editing, or paste it without invisible characters.",
      )
    : Result.ok();

/**
 * The rules every password meets before anything is written. Messages state
 * the rule, never anything about the value given.
 */
const checkReviewPassword = (
  password: string,
): Result<void, ReviewAccountCommandError> => {
  if (password.length < REVIEW_PASSWORD_MIN_LENGTH) {
    return refuse(
      "password-too-short",
      `The password must have at least ${REVIEW_PASSWORD_MIN_LENGTH} characters.`,
    );
  }
  if (password.length > REVIEW_PASSWORD_MAX_LENGTH) {
    return refuse(
      "password-too-long",
      `The password must have at most ${REVIEW_PASSWORD_MAX_LENGTH} characters.`,
    );
  }
  const noControl = checkNoControlCharacter(password);
  if (Result.isError(noControl)) {
    return noControl;
  }
  // Sign-in forms and copy-paste often trim the value, so it could not match.
  if (password.trim() !== password) {
    return refuse(
      "password-edge-whitespace",
      "The password must not start or end with a space.",
    );
  }
  return Result.ok();
};

type SetPasswordOutcome = {
  outcome: "password-set";
  sessionsRevoked: number;
  verificationsRevoked: number;
};

export const setReviewAccountPassword = async ({
  config,
  demoEmail,
  password,
  store,
}: {
  config: ReviewAccountConfig;
  demoEmail: string | undefined;
  password: string;
  store: ReviewAccountStore;
}): Promise<Result<SetPasswordOutcome, ReviewAccountCommandError>> => {
  const valid = checkReviewPassword(password);
  if (Result.isError(valid)) {
    return valid;
  }
  const checked = await checkReviewAccountPreconditions({
    config,
    demoEmail,
    provisioned: true,
    store,
  });
  if (Result.isError(checked)) {
    return checked;
  }
  const { email, organizationId, userId } = checked.value;
  if (userId === null) {
    return refuse(
      "account-missing",
      "The review account is not provisioned; run provision first.",
    );
  }
  const { sessionsRevoked, verificationsRevoked } = await store.setPassword({
    userId,
    email,
    organizationId,
    password,
  });
  return Result.ok({
    outcome: "password-set",
    sessionsRevoked,
    verificationsRevoked,
  });
};

const unreadable = () =>
  refuse(
    "password-unreadable",
    "Provide the password twice on standard input, one line each.",
  );

const decodeSecret = (
  bytes: number[],
): Result<string, ReviewAccountCommandError> => {
  // `ignoreBOM` keeps a leading U+FEFF in the value for the password rules
  // to refuse; dropped, an entry would compare and store as if typed without.
  const decoded = Result.try(() =>
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      new Uint8Array(bytes),
    ),
  );
  return Result.isError(decoded) || decoded.value.length === 0
    ? unreadable()
    : Result.ok(decoded.value);
};

/**
 * Reads successive lines from one input: each read continues where the last
 * one stopped, whatever the chunk boundaries. A line ends at LF, CR or CRLF
 * (a terminal in raw mode sends CR for Enter); the end of the input ends the
 * last line. Ctrl-C aborts. Other bytes are kept as given, so editing keys
 * typed in raw mode reach the password rules instead of being applied here.
 */
export const createSecretLineReader = (input: AsyncIterable<Uint8Array>) => {
  const bytes = (async function* () {
    for await (const chunk of input) {
      yield* chunk;
    }
  })();
  let afterCarriageReturn = false;
  return {
    readLine: async (): Promise<Result<string, ReviewAccountCommandError>> => {
      const line: number[] = [];
      for (
        let next = await bytes.next();
        next.done !== true;
        next = await bytes.next()
      ) {
        const byte = next.value;
        const crlfTail =
          afterCarriageReturn && byte === 0x0a && line.length === 0;
        afterCarriageReturn = false;
        if (crlfTail) {
          continue;
        }
        if (byte === 0x03) {
          return unreadable();
        }
        if (byte === 0x0a || byte === 0x0d) {
          afterCarriageReturn = byte === 0x0d;
          return decodeSecret(line);
        }
        line.push(byte);
        if (line.length > STDIN_MAX_BYTES) {
          return unreadable();
        }
      }
      return decodeSecret(line);
    },
    /** Releases the input; nothing more is read from it. */
    close: async () => {
      await bytes.return(undefined);
    },
  };
};

export const PASSWORD_PROMPT = "Password: ";
export const REPEAT_PASSWORD_PROMPT = "Repeat password: ";

/**
 * Reads the password and its repetition from the same input, and refuses
 * unless both lines were read and are identical, so a typo in either entry
 * changes nothing. Each entry is checked for control characters as it is
 * read, so an editing key used in one entry is named as the cause rather
 * than reported as a mismatch.
 */
export const readPasswordTwice = async ({
  input,
  prompt,
}: {
  input: AsyncIterable<Uint8Array>;
  prompt: (label: string) => void;
}): Promise<Result<string, ReviewAccountCommandError>> => {
  const reader = createSecretLineReader(input);
  const readEntry = async (
    label: string,
  ): Promise<Result<string, ReviewAccountCommandError>> => {
    prompt(label);
    const entry = await reader.readLine();
    if (Result.isError(entry)) {
      return entry;
    }
    const noControl = checkNoControlCharacter(entry.value);
    return Result.isError(noControl) ? noControl : entry;
  };
  try {
    const first = await readEntry(PASSWORD_PROMPT);
    if (Result.isError(first)) {
      return first;
    }
    const second = await readEntry(REPEAT_PASSWORD_PROMPT);
    if (Result.isError(second)) {
      return second;
    }
    return first.value === second.value
      ? first
      : refuse(
          "password-mismatch",
          "The two entries differ; nothing was changed.",
        );
  } finally {
    await reader.close();
  }
};

const USAGE = "Usage: review-account.js <provision|set-password>";

type CommandIo = {
  /** Standard input, read only by `set-password`. */
  stdin: () => AsyncIterable<Uint8Array>;
  /**
   * Called before each line `set-password` reads, with the label to show.
   * The entry point shows it on a terminal and ignores it for a pipe.
   */
  prompt: (label: string) => void;
  writeOut: (line: string) => void;
  writeErr: (line: string) => void;
};

/** Runs one command; returns the process exit code. */
export const runReviewAccountCommand = async ({
  argv,
  config,
  demoEmail,
  io,
  store,
}: {
  argv: readonly string[];
  config: ReviewAccountConfig;
  demoEmail: string | undefined;
  io: CommandIo;
  store: () => Promise<ReviewAccountStore>;
}): Promise<number> => {
  const report = (
    result: Result<object, ReviewAccountCommandError>,
  ): number => {
    if (Result.isError(result)) {
      io.writeErr(
        JSON.stringify({
          outcome: "refused",
          code: result.error.code,
          message: result.error.message,
        }),
      );
      return 1;
    }
    io.writeOut(JSON.stringify(result.value));
    return 0;
  };
  const [command, ...rest] = argv;
  if (rest.length > 0) {
    // A password passed as an argument would already sit in the process list.
    io.writeErr(USAGE);
    return 2;
  }
  if (command === "provision") {
    return report(
      await provisionReviewAccount({
        config,
        demoEmail,
        store: await store(),
      }),
    );
  }
  if (command === "set-password") {
    const password = await readPasswordTwice({
      input: io.stdin(),
      prompt: io.prompt,
    });
    if (Result.isError(password)) {
      return report(password);
    }
    return report(
      await setReviewAccountPassword({
        config,
        demoEmail,
        password: password.value,
        store: await store(),
      }),
    );
  }
  io.writeErr(USAGE);
  return 2;
};
