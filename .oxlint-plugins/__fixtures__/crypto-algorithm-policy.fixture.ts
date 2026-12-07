// Passive regression fixture for `crypto-algorithm-policy/crypto-algorithm-policy`.

import { EncryptJWT, jwtVerify, SignJWT } from "jose";
import {
  createCipheriv,
  createHash as digest,
  hkdfSync as derive,
  pbkdf2,
} from "node:crypto";
import * as nodeCrypto from "node:crypto";
import { promisify } from "node:util";

declare const key: Uint8Array;
declare const iv: Uint8Array;
declare const bytes: Uint8Array<ArrayBuffer>;
declare const token: string;
declare const signingKey: CryptoKey;
declare const jwks: CryptoKey;
declare const publicKey: nodeCrypto.KeyObject;
declare const runtimeDigest: string;
const DIGEST_FAMILY = "sha";

// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves an aliased weak digest is reported
export const legacyDigest = digest("sha1");
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const strongDigest = digest("sha512");
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves an unapproved cipher is reported
export const cbc = createCipheriv("aes-128-cbc", key, iv);
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const gcm = createCipheriv("aes-256-gcm", key, iv);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves public-key generation is confined
export const pair = nodeCrypto.generateKeyPairSync("ed25519");
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves WebCrypto signatures through globalThis are confined
export const signature = globalThis.crypto.subtle.sign(
  // oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a weak WebCrypto hash is reported
  { name: "RSASSA-PKCS1-v1_5", hash: "SHA-1" },
  signingKey,
  bytes,
);
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const mac = crypto.subtle.sign("HMAC", signingKey, bytes);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves asymmetric JOSE verification is confined
export const verified = jwtVerify(token, jwks);
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const internal = new SignJWT({})
  .setProtectedHeader({ alg: "HS256" })
  .sign(key);
export const tls = {
  // oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves disabled certificate checks are reported
  rejectUnauthorized: false,
  // oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves outdated protocol floors are reported
  minVersion: "TLSv1.1",
};
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves unsigned JOSE headers are reported
export const unsigned = { alg: "none", typ: "JWT" };
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const modern = { minVersion: "TLSv1.3", rejectUnauthorized: true };
const verifyCertificates = false;
export const aliased = {
  // oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves an aliased opt-out is reported
  rejectUnauthorized: verifyCertificates,
};
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a concatenated digest name is reported
export const concatenated = derive(`${DIGEST_FAMILY}1`, key, key, "", 32);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves an unresolved digest fails closed
export const opaque = derive(runtimeDigest, key, key, "", 32);
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const branches = derive(
  token === "" ? "sha384" : "sha512",
  key,
  key,
  "",
  32,
);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves X509Certificate verification is confined
export const issued = new nodeCrypto.X509Certificate(token).verify(publicKey);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves RSA key transport in JWE is confined
export const sealed = new EncryptJWT({})
  .setProtectedHeader({ alg: "RSA-OAEP-256", enc: "A256GCM" })
  .encrypt(publicKey);
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const wrapped = new EncryptJWT({})
  .setProtectedHeader({ alg: "A256KW", enc: "A256GCM" })
  .encrypt(key);
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a promisified weak digest is reported
export const promised = promisify(pbkdf2)(token, token, 1, 32, "sha1");
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a configurable certificate check is confined
export const configured = { rejectUnauthorized: token === "" };
const hmac = { name: "HMAC" };
// expect-clean: crypto-algorithm-policy/crypto-algorithm-policy
export const spreadStrong = { ...hmac, hash: "SHA-384" };
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a weak hash behind a spread is reported
export const spreadWeak = { ...hmac, hash: "SHA-1" };
// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- fixture proves a covered function passed as a value is confined
export const hashers = [derive];
