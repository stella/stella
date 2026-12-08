import { Result } from "better-result";

import { readFileDeliveryGrant } from "@/api/lib/file-delivery/grant";

/**
 * The storage URL a live delivery token redeems to, `null` when it names no
 * live grant. A store failure fails the test rather than reading as `null`.
 */
export const redeemFileDeliveryLink = async (
  token: string,
  now?: number,
): Promise<string | null> => {
  const grant = await readFileDeliveryGrant(token, now);
  return Result.isOk(grant) ? (grant.value?.url ?? null) : grant.unwrap();
};
