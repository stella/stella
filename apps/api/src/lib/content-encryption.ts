/**
 * Per-organization AES-256-GCM encryption for extracted
 * file content. Defense-in-depth: even if the DB is
 * compromised, extracted text stays encrypted.
 *
 * When CONTENT_ENCRYPTION_KEY is absent, content is stored
 * as plaintext wrapped in a no-op envelope so the schema
 * stays consistent. The worker env validator
 * (`apps/api/src/env-document-processing-worker.ts`)
 * requires the key unless local development access is open, so this
 * fallback only fires in local development and tests.
 */
import { Result } from "better-result";
import { hkdf } from "node:crypto";

import { sha256Hex } from "@stll/sha256/bun";

import {
  getContentEncryptionMasterKey as getMasterKey,
  readProviderKeySettings,
  validateProviderKeySettings,
} from "@/api/env-content-encryption";
import type { SafeId } from "@/api/lib/branded-types";
import { ConfigurationError } from "@/api/lib/errors/tagged-errors";
import { recordReadWork } from "@/api/lib/observability/request-work";

const AES_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const ALGORITHM = "AES-GCM";

/**
 * Derive a 256-bit key using HKDF-SHA256. The scope is the
 * `info` parameter; organization IDs and application content use distinct scopes.
 */
const deriveScopeKey = async (
  masterKey: Buffer,
  scope: string,
): Promise<Buffer> =>
  await new Promise((resolve, reject) => {
    hkdf(
      "sha256",
      masterKey,
      Buffer.alloc(0),
      scope,
      AES_KEY_BYTES,
      (err, key) => {
        if (err) {
          reject(err);
        } else {
          resolve(Buffer.from(key));
        }
      },
    );
  });

const requireEncryptionKey = (masterKey: Buffer | null) => {
  if (!masterKey) {
    throw new ConfigurationError({
      message: "Encrypted content requires CONTENT_ENCRYPTION_KEY",
    });
  }

  return masterKey;
};

// A fresh public salt gives each publication its own account-scoped key.
// Neither the content root nor a reusable member key leaves the service.
export const pinSnapshotKey = async (
  owner: { organizationId: string; userId: string },
  salt: string,
) => {
  const root = requireEncryptionKey(getMasterKey());
  const scope = JSON.stringify([
    "stella:pin-snapshot:v1",
    owner.organizationId,
    owner.userId,
    salt,
  ]);
  return (await deriveScopeKey(root, scope)).toString("hex");
};

export type EncryptedContent = {
  ciphertext: Buffer;
  iv: Buffer;
};

/**
 * Encrypt plaintext with AES-256-GCM using a scope-derived
 * key. When the master key is absent, wraps plaintext in a
 * no-op envelope (iv = 12 zero bytes, ciphertext = UTF-8).
 */
const encryptScopedContent = async (
  scope: string,
  plaintext: string,
  masterKey = getMasterKey(),
): Promise<EncryptedContent> => {
  if (!masterKey) {
    return {
      ciphertext: Buffer.from(plaintext, "utf-8"),
      iv: Buffer.alloc(IV_BYTES),
    };
  }

  const scopeKey = await deriveScopeKey(masterKey, scope);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const keyBytes = new Uint8Array(scopeKey);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    ALGORITHM,
    false,
    ["encrypt"],
  );

  const encrypted = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv, tagLength: AUTH_TAG_BYTES * 8 },
    cryptoKey,
    new TextEncoder().encode(plaintext),
  );

  return {
    ciphertext: Buffer.from(encrypted),
    iv: Buffer.from(iv),
  };
};

/**
 * Decrypt AES-256-GCM ciphertext. When the master key is
 * absent, treats ciphertext as plaintext UTF-8.
 */
const decryptScopedContent = async (
  scope: string,
  ciphertext: Buffer,
  iv: Buffer,
  providerKey?: Buffer,
): Promise<string> => {
  const masterKey = providerKey ?? getMasterKey();
  // All-zero IV means the content was stored as plaintext
  // (no-op envelope). Local development can read it without a key,
  // while strict deployments still require their configured key.
  const isPlaintext = !providerKey && iv.every((b) => b === 0);
  if (isPlaintext) {
    return ciphertext.toString("utf-8");
  }

  const scopeKey = await deriveScopeKey(requireEncryptionKey(masterKey), scope);
  const keyBytes = new Uint8Array(scopeKey);

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    ALGORITHM,
    false,
    ["decrypt"],
  );

  const decrypted = await crypto.subtle.decrypt(
    {
      name: ALGORITHM,
      iv: new Uint8Array(iv),
      tagLength: AUTH_TAG_BYTES * 8,
    },
    cryptoKey,
    new Uint8Array(ciphertext),
  );

  recordReadWork("decryptedBytes", decrypted.byteLength);
  return new TextDecoder().decode(decrypted);
};

// Assignment traffic never uses the persistent content key. Keep each
// direction and lease generation in its own derivation domain.
export const assignmentCipher = (
  root: Buffer,
  context: {
    organizationId: SafeId<"organization">;
    runId: SafeId<"documentProcessingRun">;
    generation: string;
    direction: "source" | "reading";
  },
) => {
  const scope = JSON.stringify([
    "stella:assignment:v1",
    context.organizationId,
    context.runId,
    context.generation,
    context.direction,
  ]);
  return {
    encrypt: async (plaintext: string) =>
      await encryptScopedContent(scope, plaintext, root),
    decrypt: async (ciphertext: Buffer, iv: Buffer) =>
      await decryptScopedContent(scope, ciphertext, iv, root),
  };
};

/** New supplier keys belong to a single firm, supplier and processing region.
 * Never accept a plaintext envelope for this scope. */
export const toolCredentialCipher = (
  organizationId: SafeId<"organization">,
  supplier: string,
  region: string | null,
) => {
  const scope = JSON.stringify([
    "stella:tool-credential:v1",
    organizationId,
    supplier,
    region,
  ]);
  const root = requireEncryptionKey(getMasterKey());
  return {
    encrypt: async (apiKey: string) => ({
      organizationId,
      supplier,
      region,
      ...(await encryptScopedContent(scope, apiKey, root)),
    }),
    decrypt: async (ciphertext: Buffer, iv: Buffer) =>
      await decryptScopedContent(scope, ciphertext, iv, root),
  };
};

export const encryptContent = async (
  organizationId: SafeId<"organization">,
  plaintext: string,
): Promise<EncryptedContent> =>
  await encryptScopedContent(organizationId, plaintext);

export const decryptContent = async (
  organizationId: SafeId<"organization">,
  ciphertext: Buffer,
  iv: Buffer,
): Promise<string> =>
  await decryptScopedContent(organizationId, ciphertext, iv);

// Stored provider settings used a 12-byte IV before key selection.
// Keep that reader until all saved rows and retained backups have aged out.
const PROVIDER_VERSION = 1;
const PROVIDER_SCOPE = "stella:provider-settings:v1:";

type ProviderSettingsKeys =
  | {
      AI_CONFIG_WRITE_KEY: "content";
      AI_CONFIG_ENCRYPTION_KEY?: string | undefined;
    }
  | { AI_CONFIG_WRITE_KEY: "provider"; AI_CONFIG_ENCRYPTION_KEY: string };

export const providerSettingsCipher = (settings?: ProviderSettingsKeys) => {
  // Snapshot both directions together, including for non-HTTP readers.
  const validated =
    settings === undefined
      ? readProviderKeySettings()
      : validateProviderKeySettings(settings);
  const hex = validated.AI_CONFIG_ENCRYPTION_KEY;
  const key = hex === undefined ? null : Buffer.from(hex, "hex");
  const writeKey = validated.AI_CONFIG_WRITE_KEY === "provider" ? key : null;
  return {
    encrypt: async (
      organizationId: SafeId<"organization">,
      plaintext: string,
    ) => {
      if (writeKey === null) {
        return await encryptContent(organizationId, plaintext);
      }
      const { ciphertext, iv } = await encryptScopedContent(
        PROVIDER_SCOPE + organizationId,
        plaintext,
        writeKey,
      );
      return {
        ciphertext,
        iv: Buffer.concat([Buffer.from([PROVIDER_VERSION]), iv]),
      };
    },
    decrypt: async (
      organizationId: SafeId<"organization">,
      ciphertext: Buffer,
      iv: Buffer,
    ): Promise<Result<string, "missing-key" | "decryption-failed">> => {
      if (iv.length === IV_BYTES) {
        return Result.ok(await decryptContent(organizationId, ciphertext, iv));
      }
      if (iv.length !== IV_BYTES + 1 || iv[0] !== PROVIDER_VERSION) {
        return Result.err("decryption-failed");
      }
      if (!key) {
        return Result.err("missing-key");
      }
      return Result.ok(
        await decryptScopedContent(
          PROVIDER_SCOPE + organizationId,
          ciphertext,
          iv.subarray(1),
          key,
        ),
      );
    },
  };
};

const LOOKUP_KEY_SCOPE = "stella:content-lookup:v1:";

/**
 * A stable keyed hash (HMAC-SHA256, hex) of `value` for finding an equal
 * encrypted value without decrypting: AES-GCM ciphertexts of one plaintext
 * differ, so equality is matched on this instead. The key is derived from
 * the content key per organization, so one firm's hashes match nothing in
 * another's. Without the content key (local development and tests, as for
 * the no-op envelope) it is an unkeyed SHA-256 of the same input.
 */
export const contentLookupKey = async (
  organizationId: SafeId<"organization">,
  value: string,
): Promise<string> => {
  const masterKey = getMasterKey();
  if (!masterKey) {
    return sha256Hex(`${organizationId}\u0000${value}`);
  }
  const scopeKey = await deriveScopeKey(
    masterKey,
    `${LOOKUP_KEY_SCOPE}${organizationId}`,
  );
  return new Bun.CryptoHasher("sha256", scopeKey).update(value).digest("hex");
};

/** Keyed identifiers never fall back to a guessable plaintext digest. */
export const keyedContentLookupKey = async (
  organizationId: SafeId<"organization">,
  value: string,
): Promise<Result<string, ConfigurationError>> => {
  const masterKey = getMasterKey();
  if (!masterKey) {
    return Result.err(
      new ConfigurationError({
        message: "Keyed content identifiers require CONTENT_ENCRYPTION_KEY",
      }),
    );
  }
  return Result.ok(await contentLookupKey(organizationId, value));
};

const APP_CONTENT_SCOPE = "stella:app-content:v1";

const requireAppContentKey = (): Result<void, ConfigurationError> =>
  getMasterKey()
    ? Result.ok(undefined)
    : Result.err(
        new ConfigurationError({
          message:
            "Application credential storage requires CONTENT_ENCRYPTION_KEY",
        }),
      );

export const encryptAppContent = async (
  plaintext: string,
): Promise<Result<EncryptedContent, ConfigurationError>> => {
  const configured = requireAppContentKey();
  if (Result.isError(configured)) {
    return Result.err(configured.error);
  }
  return await Result.tryPromise({
    try: async () => await encryptScopedContent(APP_CONTENT_SCOPE, plaintext),
    catch: () =>
      new ConfigurationError({
        message: "Could not prepare application content",
      }),
  });
};

export const decryptAppContent = async (
  ciphertext: Buffer,
  iv: Buffer,
): Promise<Result<string, ConfigurationError>> => {
  const configured = requireAppContentKey();
  if (Result.isError(configured)) {
    return Result.err(configured.error);
  }
  if (iv.length !== IV_BYTES || iv.every((byte) => byte === 0)) {
    return Result.err(
      new ConfigurationError({
        message: "Application credential storage requires the shared envelope",
      }),
    );
  }
  return await Result.tryPromise({
    try: async () =>
      await decryptScopedContent(APP_CONTENT_SCOPE, ciphertext, iv),
    catch: () =>
      new ConfigurationError({ message: "Could not read application content" }),
  });
};
