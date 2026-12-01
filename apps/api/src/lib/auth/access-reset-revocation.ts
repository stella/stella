import { panic } from "better-result";

import { rootDb } from "@/api/db/root";
import {
  revokeAllUserDurableCredentials,
  revokeUserProviderAccounts,
} from "@/api/lib/auth-artifacts";
import type { AddressProof } from "@/api/lib/auth/address-proof";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";

const confirmingProvider = (proof: AddressProof): string | undefined => {
  switch (proof.type) {
    case "email":
      return undefined;
    case "provider":
      return proof.providerId;
    default:
      proof satisfies never;
      return panic(`Unhandled address proof: ${String(proof)}`);
  }
};

/**
 * Confirming an account's address ends the access granted before it was
 * confirmed: every sign-in identity except the provider that confirmed it,
 * and every session and durable credential. It runs on the owner connection
 * because the confirmation happens before any session or organization scope
 * exists.
 */
export const revokeCredentialsForAccessReset = async (
  userId: SafeId<"user">,
  proof: AddressProof,
): Promise<void> =>
  await withAggregateTransaction(rootDb, async (tx) => {
    await revokeUserProviderAccounts(tx, {
      userId,
      keepProviderId: confirmingProvider(proof),
    });
    await revokeAllUserDurableCredentials(tx, userId);
  });
