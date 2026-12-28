import {
  defineRequestState,
  tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import type { AuthEndpointContext } from "@better-auth/core/context";
import type {
  DBAdapter,
  DBTransactionAdapter,
} from "@better-auth/core/db/adapter";
import { APIError } from "@better-auth/core/error";
import { panic } from "better-result";

import { requireAuthAdapterTransaction } from "@/api/lib/auth/auth-adapter-transaction";
import { EMAIL_OTP_SIGN_IN_PATH } from "@/api/lib/auth/email-otp-reset-confirmation";
import { shareAccountAddress } from "@/api/lib/db/account-row";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

type ProviderProof = { email: NormalizedEmail; providerId: string };

/**
 * The address a provider confirmed during this request's sign-in callback,
 * and that provider.
 */
const providerProof = defineRequestState<ProviderProof | null>(() => null);

export const rememberProviderProof = async (
  proof: ProviderProof,
): Promise<void> => {
  await providerProof.set(proof);
};

export const readProviderProof = async (): Promise<ProviderProof | null> =>
  await providerProof.get();

/** What confirmed the address a user update marks verified. */
export type AddressProof =
  | { type: "email"; email: NormalizedEmail }
  | { type: "provider"; email: NormalizedEmail; providerId: string };

/**
 * The proof behind a user update that marks the address verified, or
 * undefined when the update marks nothing verified. Every such write names
 * its address: a provider callback remembered the address its provider
 * confirmed, and an emailed code's request carries the address it went to.
 */
export const addressProof = async (
  update: Record<string, unknown>,
  ctx: Pick<AuthEndpointContext, "body" | "path"> | null | undefined,
): Promise<AddressProof | undefined> => {
  if (update["emailVerified"] !== true) {
    return undefined;
  }
  if (ctx === null || ctx === undefined) {
    return panic("An address is confirmed only inside an auth endpoint.");
  }
  const provider = await providerProof.get();
  if (provider !== null) {
    return {
      type: "provider",
      email: provider.email,
      providerId: provider.providerId,
    };
  }
  const named =
    update["email"] ?? (isRecord(ctx.body) ? ctx.body["email"] : undefined);
  if (typeof named !== "string") {
    return panic(
      `An address confirmation on ${ctx.path ?? "an unnamed endpoint"} names no address.`,
    );
  }
  return { type: "email", email: normalizeEmail(named) };
};

const invalidCode = () =>
  new APIError("BAD_REQUEST", { code: "INVALID_OTP", message: "Invalid OTP" });

/** The address the code of a sign-in in progress went to. */
const codeSignInAddress = (): NormalizedEmail | undefined => {
  const ctx = tryGetCurrentAuthEndpointContext();
  if (ctx?.path !== EMAIL_OTP_SIGN_IN_PATH) {
    return undefined;
  }
  const email = isRecord(ctx.body) ? ctx.body["email"] : undefined;
  return typeof email === "string"
    ? normalizeEmail(email)
    : panic("A code sign-in names no address.");
};

/**
 * Holds the account as it is until the transaction ends, and refuses unless
 * it has this address and the address is confirmed.
 */
const requireConfirmedAddress = async (
  userId: unknown,
  email: NormalizedEmail,
): Promise<void> => {
  if (typeof userId !== "string") {
    return panic("A session names no user.");
  }
  const account = await shareAccountAddress(
    requireAuthAdapterTransaction(),
    brandPersistedUserId(userId),
  );
  if (
    account === undefined ||
    !account.emailVerified ||
    normalizeEmail(account.email) !== email
  ) {
    throw invalidCode();
  }
};

type ProvenAddressWritesOptions = {
  adapter: DBTransactionAdapter;
  inTransaction: <Value>(
    write: (bound: DBTransactionAdapter) => Promise<Value>,
  ) => Promise<Value>;
};

const provenAddressWrites = ({
  adapter,
  inTransaction,
}: ProvenAddressWritesOptions): Pick<
  DBTransactionAdapter,
  "create" | "update"
> => ({
  create: async <T extends Record<string, unknown>, R = T>(
    args: Parameters<typeof adapter.create<T, R>>[0],
  ): Promise<R> => {
    const email = args.model === "session" ? codeSignInAddress() : undefined;
    if (email === undefined) {
      return await adapter.create<T, R>(args);
    }
    return await inTransaction(async (bound) => {
      await requireConfirmedAddress(args.data["userId"], email);
      return await bound.create<T, R>(args);
    });
  },
  update: async <T>(args: Parameters<typeof adapter.update>[0]) => {
    const proof =
      args.model === "user"
        ? await addressProof(args.update, tryGetCurrentAuthEndpointContext())
        : undefined;
    if (proof === undefined) {
      return await adapter.update<T>(args);
    }
    const confirmed = await adapter.update<T>({
      ...args,
      where: [
        ...args.where,
        { field: "email", value: proof.email, mode: "insensitive" },
      ],
    });
    if (confirmed === null) {
      throw invalidCode();
    }
    return confirmed;
  },
});

/**
 * Better Auth finds an account by the proven address and then confirms it by
 * id. The address may change between the two, so the write itself matches only
 * while the account still has the address the proof is for. A code sign-in
 * creates its session under the same condition, with the address confirmed.
 *
 * `/change-email` is off. It confirms the new address while the account still
 * has the old one, so this condition refuses it: turning it on needs a proof
 * that names both.
 */
export const withProvenAddress = (adapter: DBAdapter): DBAdapter => ({
  ...adapter,
  ...provenAddressWrites({
    adapter,
    inTransaction: async (write) =>
      await withAggregateTransaction(adapter, write),
  }),
  transaction: async (callback) =>
    await withAggregateTransaction(
      adapter,
      async (bound) =>
        await callback({
          ...bound,
          ...provenAddressWrites({
            adapter: bound,
            inTransaction: async (write) => await write(bound),
          }),
        }),
    ),
});
