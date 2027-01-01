import type { APIRequestContext } from "@playwright/test";
import { panic } from "better-result";
import { execFile } from "node:child_process";
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as signBytes,
  X509Certificate,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as v from "valibot";

import {
  DESKTOP_HANDOFF_PROTOCOL_HEADER,
  DESKTOP_HANDOFF_PROTOCOL_VERSION,
} from "@stll/api-contract/desktop-handoff";
import {
  DESKTOP_ACCOUNT_POLICY,
  DESKTOP_ACCOUNT_PROTOCOL_HEADER,
} from "@stll/api-contract/desktop-registry";
import { sha256Base64Url, sha256Hex } from "@stll/sha256/node";
import { Temporal } from "@stll/time";

import { API_REQUEST_TIMEOUT_MS, apiPost, E2E_API_ORIGIN } from "./api";
import type { ApiOk } from "./route-mock";

const openssl = async (args: readonly string[]) => {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "openssl",
      [...args],
      { timeout: API_REQUEST_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`openssl failed: ${stderr}`, { cause: error }));
          return;
        }
        resolve();
      },
    );
  });
};

const credentialSchema = v.object({
  status: v.literal("credential"),
  key: v.string(),
});
const sessionSchema = v.object({
  apiBaseUrl: v.string(),
  documentName: v.string(),
  sessionId: v.string(),
  sessionToken: v.string(),
  versionNumber: v.number(),
});
const digestSchema = v.object({
  digestAlgorithm: v.literal("SHA-256"),
  digestHex: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
});
const signedSchema = v.object({ versionNumber: v.number() });

const devicePublicKeySchema = v.object({ pub: v.string() });

const deviceKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
  const { pub } = v.parse(
    devicePublicKeySchema,
    publicKey.export({ format: "jwk" }),
  );
  const jwk = { alg: "ML-DSA-65", kty: "AKP", pub };
  const encode = (part: object) =>
    Buffer.from(JSON.stringify(part)).toString("base64url");
  return {
    // RFC 7638: the members in this order, without spaces.
    thumbprint: sha256Base64Url(JSON.stringify(jwk)),
    prove: (url: string, binding: { ath: string } | { nonce: string }) => {
      const claims = {
        htm: "POST",
        htu: url,
        iat: Math.floor(Temporal.Now.instant().epochMilliseconds / 1000),
        jti: randomUUID(),
        ...binding,
      };
      const input = `${encode({ typ: "dpop+jwt", alg: "ML-DSA-65", jwk })}.${encode(claims)}`;
      const signature = signBytes(null, Buffer.from(input), privateKey);
      return `${input}.${signature.toString("base64url")}`;
    },
  };
};

const post = async (
  url: string,
  body: object,
  headers: Record<string, string> = {},
) =>
  await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": "stella-desktop",
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(API_REQUEST_TIMEOUT_MS),
  });

const answer = async <T>(
  response: Response,
  schema: v.GenericSchema<unknown, T>,
) => {
  const text = await response.text();
  if (!response.ok) {
    return panic(
      `${new URL(response.url).pathname} answered ${String(response.status)}: ${text}`,
    );
  }
  return v.parse(schema, JSON.parse(text));
};

/** A key and its own certificate, as a person would hold them on a computer. */
const createCertificate = async (directory: string) => {
  await mkdir(directory, { recursive: true });
  const key = `${directory}/key.pem`;
  const certificate = `${directory}/certificate.pem`;
  await openssl([
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=Journey signer",
    "-addext",
    "keyUsage=critical,digitalSignature",
    "-keyout",
    key,
    "-out",
    certificate,
  ]);
  const { raw } = new X509Certificate(await readFile(certificate));
  return {
    der: raw,
    sign: async (digestHex: string) => {
      const digest = `${directory}/digest`;
      const signature = `${directory}/signature`;
      await writeFile(digest, Buffer.from(digestHex, "hex"));
      await openssl([
        "pkeyutl",
        "-sign",
        "-inkey",
        key,
        "-pkeyopt",
        "rsa_padding_mode:pkcs1",
        "-pkeyopt",
        "digest:sha256",
        "-in",
        digest,
        "-out",
        signature,
      ]);
      return await readFile(signature);
    },
  };
};

/**
 * Stands in for the computer that signs: it links an account with a one-time
 * grant, reports itself present, and answers the page's links with its own
 * certificate. It speaks to the API only as stella desktop does.
 */
export const connectDesktopSigner = async (
  request: APIRequestContext,
  directory: string,
) => {
  const device = deviceKey();
  const correlationId = randomUUID();
  const verifier = randomBytes(32).toString("hex");
  const grant = await apiPost<ApiOk<"v1/desktop-registry/grant", "post">>(
    request,
    "/desktop-registry/grant",
    {
      correlationId,
      deviceJkt: device.thumbprint,
      verifierHash: sha256Hex(verifier),
    },
  );
  const linkUrl = `${E2E_API_ORIGIN}/v1/desktop-registry/redeem-link`;
  const { key } = await answer(
    await post(
      linkUrl,
      {
        correlationId,
        deviceJkt: device.thumbprint,
        verifier,
        expectedUserId: grant.userId,
        expectedOrganizationId: grant.organizationId,
      },
      {
        DPoP: device.prove(linkUrl, { nonce: correlationId }),
        [DESKTOP_ACCOUNT_PROTOCOL_HEADER]: String(
          DESKTOP_ACCOUNT_POLICY.linkProtocol,
        ),
      },
    ),
    credentialSchema,
  );
  const postAsAccount = async (url: string, body: object) =>
    await post(url, body, {
      authorization: `Bearer ${key}`,
      DPoP: device.prove(url, { ath: sha256Base64Url(key) }),
      [DESKTOP_HANDOFF_PROTOCOL_HEADER]: String(
        DESKTOP_HANDOFF_PROTOCOL_VERSION,
      ),
    });

  await answer(
    await postAsAccount(`${E2E_API_ORIGIN}/v1/desktop/presence`, {
      desktopId: randomUUID(),
      version: "1.0.0",
      protocol: DESKTOP_HANDOFF_PROTOCOL_VERSION,
    }),
    v.object({ reported: v.literal(true) }),
  );
  const certificate = await createCertificate(directory);

  const redeem = async (deepLinkUrl: string) => {
    const link = new URL(deepLinkUrl);
    const api =
      link.searchParams.get("apiBaseUrl") ??
      panic("The signing link names no API");
    return await postAsAccount(`${api}/v1/pdf-signing-handoffs/redeem`, {
      handoffToken: link.searchParams.get("handoff"),
    });
  };
  return {
    certificate: certificate.der,
    redeem,
    sign: async (deepLinkUrl: string) => {
      const session = await answer(await redeem(deepLinkUrl), sessionSchema);
      const { sessionToken } = session;
      const base = `${session.apiBaseUrl}/v1/pdf-signing-sessions/${session.sessionId}`;
      const { digestHex } = await answer(
        await post(`${base}/certificate`, {
          sessionToken,
          certificate: certificate.der.toString("base64"),
          certificateChain: [],
        }),
        digestSchema,
      );
      const signature = await certificate.sign(digestHex);
      const signed = await answer(
        await post(`${base}/signature`, {
          sessionToken,
          signature: signature.toString("base64"),
        }),
        signedSchema,
      );
      return {
        documentName: session.documentName,
        baseVersion: session.versionNumber,
        version: signed.versionNumber,
      };
    },
  };
};

const BYTE_RANGE = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/gu;

/**
 * Checks a signed PDF with openssl, so the code that wrote the signature does
 * not judge it. Returns the certificate that made it.
 */
export const verifySignedPdf = async (pdf: Buffer, directory: string) => {
  const ranges = [...pdf.toString("latin1").matchAll(BYTE_RANGE)];
  const [range] = ranges;
  if (range === undefined || ranges.length !== 1) {
    return panic(`Expected one signature, found ${String(ranges.length)}`);
  }
  const [start = 0, before = 0, resume = 0, after = 0] = range
    .slice(1)
    .map(Number);
  if (start !== 0 || resume + after !== pdf.length) {
    return panic("The signature does not cover the whole file");
  }
  await mkdir(directory, { recursive: true });
  const content = `${directory}/content`;
  const signature = `${directory}/signature.der`;
  const signer = `${directory}/signer.pem`;
  // The gap between the ranges holds the signature as <hex>.
  const hex = pdf.subarray(before + 1, resume - 1).toString("latin1");
  await writeFile(
    content,
    Buffer.concat([pdf.subarray(0, before), pdf.subarray(resume)]),
  );
  await writeFile(signature, Buffer.from(hex, "hex"));
  await openssl([
    "cms",
    "-verify",
    "-binary",
    "-inform",
    "DER",
    "-in",
    signature,
    "-content",
    content,
    // The certificate vouches for itself; the caller compares it.
    "-noverify",
    "-signer",
    signer,
    "-out",
    "/dev/null",
  ]);
  return new X509Certificate(await readFile(signer)).raw;
};
