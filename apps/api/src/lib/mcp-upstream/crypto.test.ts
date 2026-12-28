import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  decryptMcpSecret,
  encryptMcpSecret,
} from "@/api/lib/mcp-upstream/crypto";

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
};

const organizationId = toSafeId<"organization">(
  "0191d14d-9a63-7d2e-a021-06053e542c85",
);
const connectorId = toSafeId<"mcpConnector">(
  "0191d14d-9a63-7d2e-a021-06053e542c86",
);
const userId = toSafeId<"user">("0191d14d-9a63-7d2e-a021-06053e542c87");
const purpose = "mcp_access_token" as const;
const secret = "super-secret-access-token";

describe("encryptMcpSecret / decryptMcpSecret", () => {
  test("roundtrips on an exact connector/purpose/user match", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    const decrypted = await decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId,
      purpose,
      userId,
    });

    expect(String(decrypted)).toBe(secret);
  });

  test("roundtrips arbitrary secret payloads (invariant over the value space)", async () => {
    // Generate valid Unicode scalar values only. Code points in the UTF-16
    // surrogate range (0xD800-0xDFFF) are not UTF-8 roundtrip-safe (a lone
    // surrogate becomes U+FFFD), which would make this fuzz nondeterministic;
    // skip the surrogate gap so every generated payload survives encrypt/decrypt.
    const SURROGATE_START = 0xd8_00;
    const SURROGATE_COUNT = 0x8_00;
    const SCALAR_VALUE_COUNT = 0x11_00_00 - SURROGATE_COUNT;
    const randomScalarValue = () => {
      const code = Math.floor(Math.random() * SCALAR_VALUE_COUNT);
      return code < SURROGATE_START ? code : code + SURROGATE_COUNT;
    };
    const payloads = Array.from({ length: 64 }, () => {
      const length = Math.floor(Math.random() * 256);
      return Array.from({ length }, () =>
        String.fromCodePoint(randomScalarValue()),
      ).join("");
    });

    const roundtrips = await Promise.all(
      payloads.map(async (payload) => {
        const { ciphertext, iv } = await encryptMcpSecret({
          connectorId,
          organizationId,
          purpose,
          secret: payload,
          userId,
        });

        const decrypted = await decryptMcpSecret({
          ciphertext,
          connectorId,
          iv,
          organizationId,
          purpose,
          userId,
        });

        return { payload, decrypted: String(decrypted) };
      }),
    );

    for (const { payload, decrypted } of roundtrips) {
      expect(decrypted).toBe(payload);
    }
  });

  test("rejects a connectorId mismatch", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    const decrypt = decryptMcpSecret({
      ciphertext,
      connectorId: toSafeId<"mcpConnector">("conn-2"),
      iv,
      organizationId,
      purpose,
      userId,
    });

    expect(await rejectionOf(decrypt)).toBeInstanceOf(HandlerError);
  });

  test("rejects a purpose mismatch", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    const decrypt = decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId,
      purpose: "mcp_refresh_token",
      userId,
    });

    expect(await rejectionOf(decrypt)).toBeInstanceOf(HandlerError);
  });

  test("rejects a userId mismatch", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    const decrypt = decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId,
      purpose,
      userId: toSafeId<"user">("user-2"),
    });

    expect(await rejectionOf(decrypt)).toBeInstanceOf(HandlerError);
  });

  // The guard arms whenever the caller supplies a userId. A stored envelope
  // minted WITHOUT a userId is treated as a mismatch (the absent envelope
  // userId fails the `"userId" in parsed` check), so supplying any userId at
  // decrypt time rejects. The user-scoping check is fail-closed: a caller
  // claiming a user identity cannot read an envelope that asserts no owner.
  test("rejects a user-less envelope when a userId is supplied", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
    });

    const decrypt = decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId,
      purpose,
      userId,
    });

    expect(await rejectionOf(decrypt)).toBeInstanceOf(HandlerError);
  });

  // A user-less envelope decrypts when no userId is supplied: the guard never
  // arms because the caller passes no userId.
  test("decrypts a user-less envelope when no userId is supplied", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
    });

    const decrypted = await decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId,
      purpose,
    });

    expect(String(decrypted)).toBe(secret);
  });

  test("stores ciphertext rather than the plaintext envelope", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    expect(ciphertext.toString("utf-8")).not.toContain(secret);
    expect(ciphertext.toString("utf-8")).not.toContain(connectorId);
    // A zero IV is the no-op plaintext envelope; real AES-GCM never mints one.
    expect(iv.every((byte) => byte === 0)).toBe(false);
  });

  test("rejects an organization mismatch (per-org key separation)", async () => {
    const { ciphertext, iv } = await encryptMcpSecret({
      connectorId,
      organizationId,
      purpose,
      secret,
      userId,
    });

    const decrypt = decryptMcpSecret({
      ciphertext,
      connectorId,
      iv,
      organizationId: toSafeId<"organization">(
        "0191d14d-9a63-7d2e-a021-06053e542c88",
      ),
      purpose,
      userId,
    });

    // The other organization's key does not open the ciphertext at all.
    expect(await rejectionOf(decrypt)).toMatchObject({
      name: "OperationError",
    });
  });
});
