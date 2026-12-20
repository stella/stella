import { Result } from "better-result";
import * as v from "valibot";

import { userIdSchema } from "./safe-id";

export const PIN_SALT_BYTES = 32;
export const MAX_PIN_BYTES = 65_536 - PIN_SALT_BYTES;
export const snapshotKey = v.pipe(
  v.string(),
  v.length(64),
  v.regex(/^[a-f0-9]+$/u),
);
export const pinCiphertext = v.pipe(
  v.string(),
  v.maxLength(4 * Math.ceil(MAX_PIN_BYTES / 3)),
  v.base64(),
);

export const pinResponse = v.strictObject({
  envelope: v.nullable(
    v.strictObject({
      userId: userIdSchema,
      organizationId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      ciphertext: pinCiphertext,
      key: snapshotKey,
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

type OpenPins = {
  owner: { userId: string; organizationId: string };
  response: unknown;
  decrypt: (input: {
    code: string;
    ciphertext: string;
    additionalData: string;
  }) => Promise<string | null>;
};

export const openPinSnapshot = async ({
  owner,
  response,
  decrypt,
}: OpenPins) => {
  const parsed = v.safeParse(pinResponse, response);
  if (!parsed.success) {
    return { type: "failed" } as const;
  }
  const { envelope } = parsed.output;
  if (envelope === null) {
    return { type: "unavailable" } as const;
  }
  if (
    envelope.userId !== owner.userId ||
    envelope.organizationId !== owner.organizationId
  ) {
    return { type: "failed" } as const;
  }
  const opened = await Result.tryPromise(async () => {
    const aad = JSON.stringify([
      "stella-pins-v2",
      envelope.userId,
      envelope.organizationId,
    ]);
    const plaintext = await decrypt({
      code: envelope.key,
      ciphertext: envelope.ciphertext,
      additionalData: aad,
    });
    return plaintext === null ? null : v.parse(groups, JSON.parse(plaintext));
  });
  if (opened.isErr() || opened.value === null) {
    return { type: "failed" } as const;
  }
  return { type: "open", groups: opened.value } as const;
};
