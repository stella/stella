import { defineRequestState } from "@better-auth/core/context";
import { panic } from "better-result";

import type { DatabaseHookContext } from "@/api/lib/auth/database-hook-context";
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
  ctx: DatabaseHookContext,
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
    return panic(`An address confirmation on ${ctx.path} names no address.`);
  }
  return { type: "email", email: normalizeEmail(named) };
};
