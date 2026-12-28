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

import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { normalizeEmail } from "@/api/lib/email/normalized-email";
import type { NormalizedEmail } from "@/api/lib/email/normalized-email";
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

const confirmProvenAddress = (
  adapter: DBTransactionAdapter,
): DBTransactionAdapter => ({
  ...adapter,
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
      throw new APIError("BAD_REQUEST", {
        code: "INVALID_OTP",
        message: "Invalid OTP",
      });
    }
    return confirmed;
  },
});

/**
 * Better Auth finds an account by the proven address and then confirms it by
 * id. The address may change between the two, so the write itself matches only
 * while the account still has the address the proof is for.
 */
export const withProvenAddress = (adapter: DBAdapter): DBAdapter => ({
  ...adapter,
  ...confirmProvenAddress(adapter),
  transaction: async (callback) =>
    await withAggregateTransaction(
      adapter,
      async (tx) => await callback(confirmProvenAddress(tx)),
    ),
});
