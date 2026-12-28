import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { jwtVerify, SignJWT } from "jose";
import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

import { sha256Base64Url } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import {
  deriveSigningKey,
  readRootSignedGrantKey,
  SIGNING_KEY_PURPOSE,
  type SigningKeyPurpose,
} from "@/api/lib/auth/signing-keys";
import { toSafeId } from "@/api/lib/branded-types";
import {
  hashDesktopEditSessionToken,
  matchCheckpointToken,
} from "@/api/lib/desktop-edit-sessions";
import {
  checkEmailUnsubscribeToken,
  createEmailUnsubscribeToken,
} from "@/api/lib/email/unsubscribe-token";
import { installedFileDeliveryGrantStore } from "@/api/lib/file-delivery/grant-store";
import {
  checkFileContentGrant,
  createFileContentGrant,
  FILE_CONTENT_GRANT_TTL_MS,
} from "@/api/lib/files/file-content-grant";
import { consumeSignupOtpRateLimit } from "@/api/lib/signup-abuse";
import {
  checkFeedbackApproval,
  createFeedbackApproval,
} from "@/api/mcp/feedback-approval";
import { redeemFileDeliveryLink } from "@/api/tests/file-delivery-links";

const testState = createTestState({ file: import.meta.path, config: env });

const ROOT_SECRET = "root-secret-fixture-".padEnd(48, "r");
const NOW = 1_800_000_000_000;

const PURPOSES = Object.keys(SIGNING_KEY_PURPOSE).filter(
  (purpose): purpose is SigningKeyPurpose => purpose in SIGNING_KEY_PURPOSE,
);

type Verifier = {
  sign: (key: Uint8Array) => Promise<string>;
  accepts: (token: string) => Promise<boolean>;
};

const grantSubject = {
  fieldId: toSafeId<"field">("019e7000-0000-7000-8000-000000000101"),
  organizationId: toSafeId<"organization">("organization-a"),
  purpose: "download" as const,
  userId: toSafeId<"user">("user-a"),
  workspaceId: toSafeId<"workspace">("019e7000-0000-7000-8000-000000000102"),
};

const approvalSubject = {
  organizationId: "organization-a",
  report: {
    area: "documents",
    kind: "bug",
    title: "A title",
    whatHappened: "What happened.",
  },
  userId: "user-a",
} as const;

const SERVICE_ASSERTION_ISSUER = "https://api.example.test";
const SIGNUP_IDENTITY = "jana.novakova@example.test";
const FILE_DELIVERY_URL = "https://objects.example.test/file";

const CHECKPOINT = {
  sessionId: toSafeId<"desktopEditSession">(
    "019e7000-0000-7000-8000-000000000103",
  ),
  userId: "user-a",
  sessionToken: "a".repeat(64),
  contentSha256Hex: "b".repeat(64),
};

/** What each purpose key signs, and the production check that verifies it. */
const VERIFIERS = {
  desktopEditSessionToken: {
    // The published encoding, written out: a version label and the request's
    // parts, each behind its four-byte length.
    sign: async (key) => {
      const hmac = createHmac("sha256", key);
      for (const part of [
        "checkpoint-token/v1",
        ...Object.values(CHECKPOINT),
      ]) {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(Buffer.byteLength(part));
        hmac.update(length).update(part);
      }
      return await Promise.resolve(hmac.digest("hex"));
    },
    accepts: async (token) =>
      await Promise.resolve(
        matchCheckpointToken(
          {
            id: CHECKPOINT.sessionId,
            createdBy: CHECKPOINT.userId,
            checkpointSha256Hex: CHECKPOINT.contentSha256Hex,
            sessionTokenHash: hashDesktopEditSessionToken(token),
          },
          CHECKPOINT,
        ).type === "replay",
      ),
  },
  fileContentGrant: {
    sign: async (key) =>
      await Promise.resolve(
        createFileContentGrant({ ...grantSubject, now: NOW, key }),
      ),
    accepts: async (grant) =>
      await Promise.resolve(
        checkFileContentGrant({
          grant,
          now: NOW,
          key: deriveSigningKey("fileContentGrant"),
          rootSigned: null,
        }).status === "valid",
      ),
  },
  fileDeliveryGrant: {
    // A link names its grant by a random token; the store holds the grant
    // sealed with this key under the token's hash.
    sign: async (key) => {
      const token = randomBytes(32).toString("base64url");
      const slot = sha256Base64Url(token);
      const iv = Buffer.alloc(12);
      const cipher = createCipheriv("aes-256-gcm", key.subarray(0, 32), iv);
      cipher.setAAD(Buffer.from(slot, "utf-8"));
      const sealed = Buffer.concat([
        iv,
        cipher.update(
          JSON.stringify({ url: FILE_DELIVERY_URL, expiresAt: NOW + 60_000 }),
          "utf-8",
        ),
        cipher.final(),
        cipher.getAuthTag(),
      ]).toString("base64url");
      const store =
        installedFileDeliveryGrantStore() ??
        panic("Expected the hermetic file delivery grant store");
      await store.write(slot, sealed, 60_000);
      return token;
    },
    accepts: async (grant) =>
      (await redeemFileDeliveryLink(grant, NOW)) === FILE_DELIVERY_URL,
  },
  emailUnsubscribe: {
    sign: async (key) =>
      await Promise.resolve(
        createEmailUnsubscribeToken({
          key,
          now: NOW,
          kind: "task_assigned",
          userId: toSafeId<"user">("user-a"),
        }),
      ),
    accepts: async (token) =>
      await Promise.resolve(
        checkEmailUnsubscribeToken({
          key: deriveSigningKey("emailUnsubscribe"),
          now: NOW,
          token,
        }).status === "valid",
      ),
  },
  feedbackApproval: {
    sign: async (key) =>
      await Promise.resolve(
        createFeedbackApproval({ ...approvalSubject, key, now: NOW }),
      ),
    accepts: async (approval) =>
      await Promise.resolve(
        checkFeedbackApproval({
          ...approvalSubject,
          approval,
          key: deriveSigningKey("feedbackApproval"),
          now: NOW,
        }) === "valid",
      ),
  },
  idJagServiceAssertion: {
    sign: async (key) =>
      await new SignJWT({})
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(SERVICE_ASSERTION_ISSUER)
        .sign(key),
    accepts: async (assertion) =>
      await Promise.allSettled([
        jwtVerify(assertion, deriveSigningKey("idJagServiceAssertion"), {
          algorithms: ["HS256"],
          issuer: SERVICE_ASSERTION_ISSUER,
        }),
      ]).then(([settlement]) => settlement.status === "fulfilled"),
  },
  signupAbuseIdentity: {
    sign: async (key) =>
      await Promise.resolve(
        new Bun.CryptoHasher("sha256", key)
          .update(SIGNUP_IDENTITY)
          .digest("hex"),
      ),
    accepts: async (digest) => {
      const counted: string[] = [];
      await consumeSignupOtpRateLimit({
        context: {
          increment: async (key) => {
            counted.push(key);
            return await Promise.resolve({
              count: 1,
              nextReset: new Date(NOW + 60_000),
              start: NOW,
            });
          },
        },
        identity: SIGNUP_IDENTITY,
        kind: "email",
      });
      return counted.some((key) => key.endsWith(`:${digest}`));
    },
  },
} as const satisfies Record<SigningKeyPurpose, Verifier>;

describe("per-purpose signing keys", () => {
  test("every purpose has its own key, none of them the auth secret", () => {
    testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET);
    const keys = PURPOSES.map((purpose) =>
      Buffer.from(deriveSigningKey(purpose)).toString("hex"),
    );

    expect(new Set(keys).size).toBe(PURPOSES.length);
    expect(keys).not.toContain(Buffer.from(ROOT_SECRET).toString("hex"));
  });

  test("a key follows the configured auth secret", () => {
    testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET);
    const first = deriveSigningKey("fileContentGrant");
    testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET.replace("r", "s"));

    expect(deriveSigningKey("fileContentGrant")).not.toEqual(first);
  });

  for (const verifier of PURPOSES) {
    test(`${verifier} accepts only tokens signed with its own key`, async () => {
      testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET);
      const { accepts, sign } = VERIFIERS[verifier];

      for (const signer of PURPOSES) {
        const token = await sign(deriveSigningKey(signer));
        expect({ signer, accepted: await accepts(token) }).toEqual({
          signer,
          accepted: signer === verifier,
        });
      }
      expect(await accepts(await sign(Buffer.from(ROOT_SECRET)))).toBe(false);
    });
  }

  test("ID-JAG service assertions keep the key they were issued under", () => {
    testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET);

    expect(deriveSigningKey("idJagServiceAssertion")).toEqual(
      new Uint8Array(
        hkdfSync(
          "sha256",
          ROOT_SECRET,
          new Uint8Array(0),
          "stella/agent-auth/id-jag-service-assertion/v1",
          32,
        ),
      ),
    );
  });
});

describe("the window for grants signed with the auth secret", () => {
  const startedAt = Date.UTC(2026, 11, 1, 9);

  test("is open for one grant lifetime after the process starts", () => {
    testState.setConfig("BETTER_AUTH_SECRET", ROOT_SECRET);

    expect(
      readRootSignedGrantKey({
        now: startedAt + FILE_CONTENT_GRANT_TTL_MS,
        startedAt,
        grantLifetimeMs: FILE_CONTENT_GRANT_TTL_MS,
      }),
    ).toEqual({ secret: ROOT_SECRET });
    expect(
      readRootSignedGrantKey({
        now: startedAt + FILE_CONTENT_GRANT_TTL_MS + 1,
        startedAt,
        grantLifetimeMs: FILE_CONTENT_GRANT_TTL_MS,
      }),
    ).toBeNull();
  });

  test("stays closed for a process started after the retirement date", () => {
    const lateStart = Date.UTC(2026, 11, 14, 0, 0, 1);

    expect(
      readRootSignedGrantKey({
        now: lateStart,
        startedAt: lateStart,
        grantLifetimeMs: FILE_CONTENT_GRANT_TTL_MS,
      }),
    ).toBeNull();
  });
});
