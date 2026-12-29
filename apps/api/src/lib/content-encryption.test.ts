import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { providerKeyViolation } from "@/api/env-provider-key";
import { toSafeId } from "@/api/lib/branded-types";
import {
  assignmentCipher,
  contentLookupKey,
  decryptContent,
  encryptContent,
  keyedContentLookupKey,
  providerSettingsCipher,
  toolCredentialCipher,
} from "@/api/lib/content-encryption";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { currentReadWork } from "@/api/lib/observability/request-work";

/**
 * Behavioural coverage for the real AES-256-GCM envelope. `CONTENT_ENCRYPTION_KEY`
 * is set by `tests/setup-env.ts`, so every case below runs the production cipher.
 *
 * The separate environment subprocess test covers strict missing-key refusal
 * without changing this process's shared encryption settings.
 */

const organizationId = toSafeId<"organization">(
  "0191d14d-9a63-7d2e-a021-06053e542c85",
);
const otherOrganizationId = toSafeId<"organization">(
  "0191d14d-9a63-7d2e-a021-06053e542c86",
);
const plaintext = "Clause 4.2 — indemnity, Kč 1 000 000, řádně a včas.";

/** A copy of `source` with one byte changed, so the GCM tag no longer matches. */
const flipByteAt = (source: Buffer, index: number): Buffer => {
  const byte = source.at(index);
  if (byte === undefined) {
    throw new Error(`ciphertext has no byte at index ${index}`);
  }
  const tampered = Buffer.from(source);
  tampered.set([(byte + 1) % 256], index);
  return tampered;
};

test("assignment handoffs are specific to their key, job, generation and direction", async () => {
  const root = Buffer.alloc(32, 7);
  const context = {
    organizationId,
    runId: toSafeId<"documentProcessingRun">(
      "0191d14d-9a63-7d2e-a021-06053e542c87",
    ),
    generation: "first",
    direction: "source",
  } as const;
  const source = assignmentCipher(root, context);
  const { ciphertext, iv } = await source.encrypt(plaintext);
  expect(await source.decrypt(ciphertext, iv)).toBe(plaintext);
  for (const other of [
    assignmentCipher(Buffer.alloc(32, 8), context),
    assignmentCipher(root, { ...context, organizationId: otherOrganizationId }),
    assignmentCipher(root, {
      ...context,
      runId: toSafeId<"documentProcessingRun">(
        "0191d14d-9a63-7d2e-a021-06053e542c88",
      ),
    }),
    assignmentCipher(root, { ...context, generation: "next" }),
    assignmentCipher(root, { ...context, direction: "reading" }),
  ]) {
    expect(await rejectionOf(other.decrypt(ciphertext, iv))).toBeInstanceOf(
      DOMException,
    );
  }
  expect(
    await rejectionOf(decryptContent(organizationId, ciphertext, iv)),
  ).toBeInstanceOf(DOMException);
  const published = await encryptContent(organizationId, plaintext);
  expect(
    await rejectionOf(source.decrypt(published.ciphertext, published.iv)),
  ).toBeInstanceOf(DOMException);
});

describe("encryptContent / decryptContent", () => {
  test("roundtrips a payload for the same organization", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    await runWithQueryCounter(async () => {
      expect(await decryptContent(organizationId, ciphertext, iv)).toBe(
        plaintext,
      );
      expect(currentReadWork()?.decryptedBytes).toBe(
        Buffer.byteLength(plaintext),
      );
    });
  });

  test("roundtrips an empty payload", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, "");

    expect(await decryptContent(organizationId, ciphertext, iv)).toBe("");
  });

  test("stores ciphertext, never the plaintext bytes", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    expect(ciphertext.toString("utf-8")).not.toBe(plaintext);
    expect(ciphertext.includes(Buffer.from(plaintext, "utf-8"))).toBe(false);
    // A 12-byte zero IV marks the no-op plaintext envelope used when no master
    // key is configured; the encrypting path must never mint one.
    expect(iv.every((byte) => byte === 0)).toBe(false);
    expect(iv).toHaveLength(12);
  });

  test("produces a fresh IV and distinct ciphertext for identical input", async () => {
    const first = await encryptContent(organizationId, plaintext);
    const second = await encryptContent(organizationId, plaintext);

    expect(first.iv.equals(second.iv)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(
      await decryptContent(organizationId, first.ciphertext, first.iv),
    ).toBe(await decryptContent(organizationId, second.ciphertext, second.iv));
  });

  test("separates tenants: another organization cannot decrypt", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    expect(
      await rejectionOf(decryptContent(otherOrganizationId, ciphertext, iv)),
    ).toBeInstanceOf(DOMException);
  });

  test("encrypts the same plaintext to different ciphertext per organization", async () => {
    const mine = await encryptContent(organizationId, plaintext);
    const theirs = await encryptContent(otherOrganizationId, plaintext);

    expect(mine.ciphertext.equals(theirs.ciphertext)).toBe(false);
  });

  test("rejects a tampered ciphertext body", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    expect(
      await rejectionOf(
        decryptContent(organizationId, flipByteAt(ciphertext, 0), iv),
      ),
    ).toBeInstanceOf(DOMException);
  });

  test("rejects a tampered auth tag (the trailing 16 bytes)", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    expect(
      await rejectionOf(
        decryptContent(
          organizationId,
          flipByteAt(ciphertext, ciphertext.length - 1),
          iv,
        ),
      ),
    ).toBeInstanceOf(DOMException);
  });

  test("rejects a truncated ciphertext (auth tag stripped)", async () => {
    const { ciphertext, iv } = await encryptContent(organizationId, plaintext);

    expect(
      await rejectionOf(
        decryptContent(organizationId, ciphertext.subarray(0, 4), iv),
      ),
    ).toBeInstanceOf(DOMException);
  });

  test("rejects a mismatched IV", async () => {
    const { ciphertext } = await encryptContent(organizationId, plaintext);
    const { iv: otherIv } = await encryptContent(organizationId, plaintext);

    expect(
      await rejectionOf(decryptContent(organizationId, ciphertext, otherIv)),
    ).toBeInstanceOf(DOMException);
  });

  test("reads a zero-IV envelope back as stored plaintext", async () => {
    // Rows written before a master key existed carry an all-zero IV; they must
    // keep reading back as UTF-8 rather than failing decryption.
    expect(
      await decryptContent(
        organizationId,
        Buffer.from(plaintext, "utf-8"),
        Buffer.alloc(12),
      ),
    ).toBe(plaintext);
  });
});

describe("contentLookupKey", () => {
  test("is stable for one value, so equal entries meet without decryption", async () => {
    expect(await contentLookupKey(organizationId, plaintext)).toBe(
      await contentLookupKey(organizationId, plaintext),
    );
    expect(await contentLookupKey(organizationId, plaintext)).toMatch(
      /^[0-9a-f]{64}$/u,
    );
  });

  test("tells different values apart and never carries the plaintext", async () => {
    const key = await contentLookupKey(organizationId, plaintext);

    expect(await contentLookupKey(organizationId, `${plaintext} `)).not.toBe(
      key,
    );
    expect(key).not.toContain(Buffer.from(plaintext).toHex());
  });

  test("separates tenants: one value hashes differently per organization", async () => {
    expect(await contentLookupKey(organizationId, plaintext)).not.toBe(
      await contentLookupKey(otherOrganizationId, plaintext),
    );
  });
});

test("required keyed identifiers preserve the keyed format and never equal the public digest", async () => {
  const identifier = (
    await keyedContentLookupKey(organizationId, plaintext)
  ).unwrap();
  expect(identifier).toBe(await contentLookupKey(organizationId, plaintext));
  expect(identifier).not.toBe(sha256Hex(`${organizationId}\u0000${plaintext}`));
});

describe("organization provider settings", () => {
  const key = "18".repeat(32);
  const legacy = providerSettingsCipher({ AI_CONFIG_WRITE_KEY: "content" });
  const reader = providerSettingsCipher({
    AI_CONFIG_WRITE_KEY: "content",
    AI_CONFIG_ENCRYPTION_KEY: key,
  });
  const writer = providerSettingsCipher({
    AI_CONFIG_WRITE_KEY: "provider",
    AI_CONFIG_ENCRYPTION_KEY: key,
  });

  test("an initialized writer uses the same key for writes and reads", async () => {
    const settings = {
      AI_CONFIG_WRITE_KEY: "provider" as const,
      AI_CONFIG_ENCRYPTION_KEY: key,
    };
    const active = providerSettingsCipher(settings);
    settings.AI_CONFIG_ENCRYPTION_KEY = "29".repeat(32);
    const saved = await active.encrypt(organizationId, plaintext);
    for (const cipher of [active, reader]) {
      expect(
        (
          await cipher.decrypt(organizationId, saved.ciphertext, saved.iv)
        ).unwrap(),
      ).toBe(plaintext);
    }
  });

  test("invalid key material is rejected at initialization", () => {
    for (const hex of ["", "aa".repeat(31), "z".repeat(64), "ab".repeat(33)]) {
      expect(() =>
        providerSettingsCipher({
          AI_CONFIG_WRITE_KEY: "provider",
          AI_CONFIG_ENCRYPTION_KEY: hex,
        }),
      ).toThrow("Invalid provider settings key configuration");
    }
  });

  test("reader rollout preserves existing settings and writes", async () => {
    const saved = await encryptContent(organizationId, plaintext);
    const during = await reader.encrypt(organizationId, plaintext);
    expect(
      await decryptContent(organizationId, during.ciphertext, during.iv),
    ).toBe(plaintext);
    for (const cipher of [reader, writer]) {
      expect(
        (
          await cipher.decrypt(organizationId, saved.ciphertext, saved.iv)
        ).unwrap(),
      ).toBe(plaintext);
    }
  });

  test("new settings require both the provider key and organization", async () => {
    const { ciphertext, iv } = await writer.encrypt(organizationId, plaintext);
    expect(iv.length).toBe(13);
    expect(
      (await reader.decrypt(organizationId, ciphertext, iv)).unwrap(),
    ).toBe(plaintext);
    const unavailable = await legacy.decrypt(organizationId, ciphertext, iv);
    expect(unavailable.isErr() && unavailable.error).toBe("missing-key");
    const other = providerSettingsCipher({
      AI_CONFIG_WRITE_KEY: "content",
      AI_CONFIG_ENCRYPTION_KEY: "29".repeat(32),
    });
    expect(
      await rejectionOf(other.decrypt(organizationId, ciphertext, iv)),
    ).toBeInstanceOf(DOMException);
    expect(
      await rejectionOf(reader.decrypt(otherOrganizationId, ciphertext, iv)),
    ).toBeInstanceOf(DOMException);
    const unknownVersion = await reader.decrypt(
      organizationId,
      ciphertext,
      flipByteAt(iv, 0),
    );
    expect(unknownVersion.isErr() && unknownVersion.error).toBe(
      "decryption-failed",
    );
  });

  test("the two keys must be distinct regardless of hex casing", () => {
    expect(
      providerKeyViolation(
        {
          AI_CONFIG_ENCRYPTION_KEY: "af".repeat(32),
          AI_CONFIG_WRITE_KEY: "content",
        },
        "AF".repeat(32),
      ),
    ).toContain("independent");
  });

  test("provider writes require a configured key", () => {
    expect(
      providerKeyViolation({ AI_CONFIG_WRITE_KEY: "provider" }, undefined),
    ).toContain("require AI_CONFIG_ENCRYPTION_KEY");
  });
});

test("supplier credentials belong to one firm, supplier and region", async () => {
  const cipher = toolCredentialCipher(organizationId, "exa", "eu");
  const { ciphertext, iv } = await cipher.encrypt(plaintext);
  expect(await cipher.decrypt(ciphertext, iv)).toBe(plaintext);
  for (const wrong of [
    toolCredentialCipher(otherOrganizationId, "exa", "eu"),
    toolCredentialCipher(organizationId, "different", "eu"),
    toolCredentialCipher(organizationId, "exa", "standard"),
    toolCredentialCipher(organizationId, "exa", null),
  ]) {
    expect(await rejectionOf(wrong.decrypt(ciphertext, iv))).toBeInstanceOf(
      DOMException,
    );
  }
});
