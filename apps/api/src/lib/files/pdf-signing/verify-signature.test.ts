import { beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import * as pkijs from "pkijs";

import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  applySignature,
  captureSigningDigest,
} from "@/api/lib/files/pdf-signing/sign-pdf";
import { verifyDesktopSignature } from "@/api/lib/files/pdf-signing/verify-signature";
import { createSelfSignedCertificate } from "@/api/tests/helpers/self-signed-certificate";
import { settled } from "@/api/tests/helpers/settled";
import { createTestRsaKeyPool } from "@/api/tests/helpers/test-pki";

const keyPool = createTestRsaKeyPool();
beforeEach(() => keyPool.reset());

const SIGNING_TIME = new Date("2026-06-01T12:00:00.000Z");

/** Node's view of a WebCrypto private key, to sign the way a keychain does. */
const nodeKey = async (privateKey: CryptoKey) =>
  crypto.createPrivateKey({
    key: Buffer.from(await crypto.subtle.exportKey("pkcs8", privateKey)),
    format: "der",
    type: "pkcs8",
  });

const prepare = async (keyType: "RSA" | "EC") => {
  const { der, privateKey } = await createSelfSignedCertificate({
    keyPool,
    keyType,
    notAfter: new Date(SIGNING_TIME.getTime() + 3_600_000),
    notBefore: new Date(SIGNING_TIME.getTime() - 3_600_000),
  });
  const created = new PdfFixture();
  created.addPage({ width: 300, height: 400 });
  const invocation = {
    basePdf: created.bytes(),
    certificate: der,
    certificateChain: [],
    keyType,
    location: null,
    placeholderSize: 16_384,
    reason: null,
    reserveTimestamp: false,
    signatureAlgorithm: keyType === "RSA" ? "RSASSA-PKCS1-v1_5" : "ECDSA",
    signingTime: SIGNING_TIME,
    stamp: null,
  } as const satisfies Parameters<typeof captureSigningDigest>[0];
  const { signedAttributes, digestHex } = await settled(
    captureSigningDigest(invocation),
  );
  return {
    der,
    key: await nodeKey(privateKey),
    signedAttributes,
    invocation,
    digestHex,
  };
};

describe("verifying the desktop's signature before embedding it", () => {
  test.each(["RSA", "EC"] as const)(
    "reopens and verifies a detached %s signature over the two PDF ranges",
    async (keyType) => {
      const { invocation, key, signedAttributes, digestHex } =
        await prepare(keyType);
      const { bytes } = await settled(
        applySignature({
          ...invocation,
          permit: grantThirdPartyOutboundPermit(),
          expectedDigestHex: digestHex,
          signature: crypto.sign("sha256", signedAttributes, {
            key,
            dsaEncoding: "der",
          }),
          certificateChainComplete: true,
          timestampAuthorities: [],
          timestampTrust: { anchors: [], pinnedUnits: new Set<string>() },
        }),
      );
      const range = /\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/u.exec(
        Buffer.from(bytes).toString("latin1"),
      );
      expect(range).not.toBeNull();
      const left = Number(range?.[1]);
      const right = Number(range?.[2]);
      expect(right + Number(range?.[3])).toBe(bytes.length);
      const contents = Buffer.from(
        bytes.subarray(left + 1, right - 1),
      ).toString("ascii");
      const envelope = pkijs.ContentInfo.fromBER(
        new Uint8Array(Buffer.from(contents, "hex")),
      );
      const signed = new pkijs.SignedData({ schema: envelope.content });
      const covered = new Uint8Array(
        Buffer.concat([bytes.subarray(0, left), bytes.subarray(right)]),
      );
      expect(await signed.verify({ signer: 0, data: covered.buffer })).toBe(
        true,
      );
    },
  );

  test.each(["RSA", "EC"] as const)(
    "accepts a %s signature over the signed attributes",
    async (keyType) => {
      const { der, key, signedAttributes } = await prepare(keyType);
      const signature = crypto.sign("sha256", signedAttributes, {
        key,
        dsaEncoding: "der",
      });

      expect(
        verifyDesktopSignature({
          certificate: der,
          keyType,
          signature,
          signedAttributes,
        }),
      ).toBe(true);
    },
  );

  test.each(["RSA", "EC"] as const)(
    "refuses a %s signature made with a key the certificate does not hold",
    async (keyType) => {
      const { der, signedAttributes } = await prepare(keyType);
      const other = await prepare(keyType);
      const signature = crypto.sign("sha256", signedAttributes, {
        key: other.key,
        dsaEncoding: "der",
      });

      expect(
        verifyDesktopSignature({
          certificate: der,
          keyType,
          signature,
          signedAttributes,
        }),
      ).toBe(false);
    },
  );

  test("refuses a signature over different signed attributes", async () => {
    const { der, key, signedAttributes } = await prepare("RSA");
    const tampered = new Uint8Array(signedAttributes);
    tampered[tampered.length - 1] = tampered.at(-1) === 0 ? 1 : 0;
    const signature = crypto.sign("sha256", tampered, key);

    expect(
      verifyDesktopSignature({
        certificate: der,
        keyType: "RSA",
        signature,
        signedAttributes,
      }),
    ).toBe(false);
  });

  test("refuses bytes that are not a signature at all", async () => {
    const { der, signedAttributes } = await prepare("EC");

    for (const signature of [new Uint8Array(0), new Uint8Array(64).fill(7)]) {
      expect(
        verifyDesktopSignature({
          certificate: der,
          keyType: "EC",
          signature,
          signedAttributes,
        }),
      ).toBe(false);
    }
  });
});
