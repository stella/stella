import { openPinSnapshot, pinResponse } from "@stll/api-contract/pin-sync";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";

type PinUnlock = {
  source: AccessTokenSource;
  fetch: Fetch;
  decrypt: Parameters<typeof openPinSnapshot>[0]["decrypt"];
};

export const unlockPins = async ({ source, fetch, decrypt }: PinUnlock) => {
  const session = source.session();
  if (session === undefined) {
    return { type: "failed" } as const;
  }
  const result = await requestApi({
    path: "/v1/desktop/pin-sync",
    schema: pinResponse,
    fetch,
    source,
  });
  if (result.isErr()) {
    if (result.error._tag === "SignedOutError") {
      return { type: "signedOut" } as const;
    }
    return { type: "failed" } as const;
  }
  if (result.value.envelope === null) {
    return { type: "unavailable" } as const;
  }
  const outcome = await openPinSnapshot({
    owner: {
      userId: session.userId,
      organizationId: result.value.envelope.organizationId,
    },
    response: result.value,
    decrypt,
  });
  return source.session()?.signInId === session.signInId
    ? outcome
    : ({ type: "failed" } as const);
};
