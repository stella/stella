import { Result } from "better-result";
import * as v from "valibot";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";

const response = v.strictObject({
  envelope: v.nullable(
    v.strictObject({
      userId: v.string(),
      organizationId: v.string(),
      ciphertext: v.pipe(v.string(), v.maxLength(87_384), v.base64()),
    }),
  ),
});

const groups = v.pipe(
  v.array(
    v.strictObject({
      name: v.pipe(v.string(), v.nonEmpty()),
      pins: v.pipe(v.array(v.pipe(v.string(), v.nonEmpty())), v.nonEmpty()),
    }),
  ),
  v.nonEmpty(),
  v.maxLength(24),
);

export type PinGroups = v.InferOutput<typeof groups>;

export const pinCode = /^[a-f0-9]{32}$/iu;

type PinUnlock = {
  source: AccessTokenSource;
  code: string;
  fetch: Fetch;
  decrypt: (input: {
    code: string;
    ciphertext: string;
    additionalData: string;
  }) => Promise<string | null>;
};

export const unlockPins = async ({
  source,
  code,
  fetch,
  decrypt,
}: PinUnlock) => {
  const session = source.session();
  if (session === undefined || !pinCode.test(code)) {
    return { type: "failed" } as const;
  }
  // The key stays on the device. Even a failed unlock sends no candidate key.
  const result = await requestApi({
    path: "/v1/desktop/pin-sync",
    schema: response,
    fetch,
    source,
  });
  if (result.isErr()) {
    if (result.error._tag === "SignedOutError") {
      return { type: "signedOut" } as const;
    }
    return { type: "failed" } as const;
  }
  const { envelope } = result.value;
  if (envelope === null) {
    return { type: "unavailable" } as const;
  }
  if (envelope.userId !== session.userId) {
    return { type: "failed" } as const;
  }
  const opened = await Result.tryPromise(async () => {
    const aad = JSON.stringify([
      "stella-pins-v1",
      envelope.userId,
      envelope.organizationId,
    ]);
    const plaintext = await decrypt({
      code,
      ciphertext: envelope.ciphertext,
      additionalData: aad,
    });
    return plaintext === null ? null : v.parse(groups, JSON.parse(plaintext));
  });
  if (
    opened.isErr() ||
    opened.value === null ||
    source.session()?.signInId !== session.signInId
  ) {
    return { type: "failed" } as const;
  }
  return { type: "open", groups: opened.value } as const;
};
