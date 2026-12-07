import { expect, test } from "bun:test";

import { lintRuleAcrossFiles, lintSingleRule } from "./lint-single-rule.ts";

const RULE = "crypto-algorithm-policy";

// Each case is one line; `expected` lists the lines that must report.
const lines = (...cases: readonly string[]) => cases.join("\n");

// Fixture owners, so a test never depends on which files the real registry
// lists.
const owner = (
  reason: string,
  sites: readonly string[],
  weakAlgorithms: readonly string[] = [],
) => ({ reason, counterpart: "Counterparty", sites, weakAlgorithms });

const OWNERS = {
  "src/owner.ts": owner("external-protocol", ["public-key"]),
  "src/xades.ts": owner("legacy-verification", [], ["SHA-1"]),
  "src/ksef.ts": owner("external-protocol", [], ["AES-CBC"]),
  "src/identifier.ts": owner("persisted-identifier", [], ["SHA-1"]),
  "src/pairing.ts": owner("legacy-verification", ["unresolved-digest"]),
  "src/redis.ts": owner("operator-tls-opt-out", ["tls-override"]),
  "src/relay.ts": owner("external-protocol", ["indirect-use"]),
  // A claim its reason does not admit admits nothing.
  "src/mismatch.ts": owner("persisted-identifier", ["public-key"]),
};

const withOwners = { ruleOptions: { owners: OWNERS } };

const weakDigests = lines(
  'import { createHash as h, createHmac, pbkdf2 } from "node:crypto";',
  'import crypto from "crypto";',
  'import { CryptoHasher } from "bun";',
  'h("md5");',
  'crypto.createHash("SHA-1");',
  'createHmac("sha1", key);',
  'require("node:crypto").createHash("ripemd160");',
  'new Bun.CryptoHasher("sha1");',
  'new CryptoHasher("md4");',
  "Bun.SHA1.hash(bytes);",
  'globalThis.crypto.subtle.digest("SHA-1", bytes);',
  'const { subtle } = crypto; subtle.digest({ name: "SHA-1" }, bytes);',
  'const ALGORITHM = "sha1"; h(ALGORITHM);',
  'const params = { name: "HMAC", hash: "SHA-1" };',
  'h("sha256"); h("sha3-512"); new Bun.CryptoHasher("sha384"); h("sha512-256");',
  'window.crypto.subtle.digest("SHA-256", bytes);',
  'const local = (crypto) => crypto.subtle.digest("SHA-1", bytes);',
  'const unrelated = { name: "row", hash: "sha1" };',
  'const row = { name: file.name, hash: "sha1" }; const etag = { name: "ETag", hash: "md5sum-of-body" };',
  'h.call(null, "md5");',
  'h.apply(null, ["md5"]);',
  'const base = { name: "HMAC" }; const spread = { ...base, hash: "SHA-1" };',
  'const opaque = { ...runtimeParams, hash: "SHA-1" };',
  'const algs = { weak: "md5" } as const; h(algs.weak);',
  'crypto.webcrypto.subtle.digest("SHA-1", bytes); globalThis.crypto?.subtle?.digest("SHA-1", bytes);',
  'Bun.CryptoHasher.hash("sha1", d); const { CryptoHasher: Hasher } = Bun; new Hasher("md5");',
  '(await import("node:crypto")).createHash("md5");',
  'const ALG = "sha256" as const; h(ALG); Bun.hash("x"); Bun.password.hash(pw);',
  'crypto.subtle.importKey("raw", k, { name: "HMAC", hash: { name: "SHA-1" } }, false, ["sign"]);',
);

test("reports weak digests through imports, aliases, globals, spreads and algorithm objects", async () => {
  expect(await lintSingleRule(RULE, weakDigests)).toEqual([
    4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 20, 21, 22, 23, 24, 25, 25, 26, 26,
    27, 29,
  ]);
});

const wrapped = lines(
  'import { pbkdf2, generateKeyPair, createHash } from "node:crypto";',
  'import { promisify } from "node:util";',
  'import util from "util";',
  'promisify(pbkdf2)(password, salt, 1, 32, "sha1");',
  'const derive = util.promisify(pbkdf2); derive(password, salt, 1, 32, "md5");',
  'promisify(pbkdf2)(password, salt, 1, 32, "sha512");',
  'const generate = promisify(generateKeyPair); generate("rsa", {});',
  'function typed(c: typeof import("node:crypto")) { return c.createHash("md5"); }',
  'function subtle(s: SubtleCrypto) { return s.digest("SHA-1", bytes); }',
  "function untyped(c) { return c.createHash(runtime); }",
);

test("follows promisify wrappers and typed crypto parameters", async () => {
  expect(await lintSingleRule(RULE, wrapped)).toEqual([4, 5, 7, 8, 9]);
});

const indirect = lines(
  'import nodeCrypto, { createHash, createHmac } from "node:crypto";',
  'export { createHash as digest, randomUUID } from "node:crypto";',
  'export * from "jose";',
  'export const exported = createHash; ["md5"].map(createHash);',
  "nodeCrypto[method](runtime);",
  "const bound = createHmac.bind(null);",
  "createHash.apply(null, algorithmList);",
  "const run = flag ? createHash : createHmac;",
  'const alias = createHash; alias("sha256"); nodeCrypto.constants[key];',
  'const uuid = "randomUUID"; crypto[uuid](); nodeCrypto[uuid]();',
  'const named = flag ? "randomUUID" : "createHash"; nodeCrypto[named]("sha512");',
  'const part = "subtle"; crypto[part].digest("SHA-512", bytes);',
);

test("reports a covered function used where its algorithm cannot be checked", async () => {
  expect(await lintSingleRule(RULE, indirect)).toEqual([
    2, 3, 4, 4, 5, 6, 7, 8, 8, 11, 12,
  ]);
  expect(
    await lintRuleAcrossFiles(
      RULE,
      { "src/relay.ts": indirect, "src/relay.test.ts": indirect },
      withOwners,
    ),
  ).toEqual({ "src/relay.test.ts": [], "src/relay.ts": [] });
});

const ciphers = lines(
  'import { createCipheriv, createDecipheriv, createCipher, generateKeySync, generateKey } from "node:crypto";',
  'createDecipheriv("aes-256-cbc", key, iv);',
  "createCipheriv(algorithm, key, iv);",
  'createCipher("aes192", key);',
  'crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, bytes);',
  'crypto.subtle.importKey("raw", bytes, "AES-CTR", false, ["encrypt"]);',
  'crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt"]);',
  'createCipheriv("chacha20-poly1305", key, iv); createDecipheriv("AES-256-GCM", key, iv);',
  'crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);',
  'crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);',
  'generateKeySync("aes", { length: 128 });',
  'generateKey("hmac", { length: 128 }, done);',
  "generateKeySync(type, { length: 256 });",
  'generateKeySync("aes", { length: 256 }); generateKey("hmac", { length: 512 }, done);',
);

test("allows only AES-256-GCM and ChaCha20-Poly1305, 256-bit new keys, and fails closed on unknown ciphers", async () => {
  expect(await lintSingleRule(RULE, ciphers)).toEqual([
    2, 3, 4, 5, 6, 7, 11, 12, 13,
  ]);
});

const transport = lines(
  "const insecure = { rejectUnauthorized: false };",
  'const old = { minVersion: "TLSv1" };',
  'const pinned = { secureProtocol: "TLSv1_2_method" };',
  'const header = { alg: "none", typ: "JWT" };',
  'const accepted = { algorithms: ["RS256", "none"] };',
  "const rsa = { modulusLength: 2048, publicExponent: 65537 };",
  'const fine = { rejectUnauthorized: true, minVersion: "TLSv1.2", alg: "EdDSA", modulusLength: 4096 };',
  'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";',
  "agent.options.rejectUnauthorized = false;",
  "const configured = { rejectUnauthorized: !verify };",
  "const fallback = { rejectUnauthorized: options.verify ?? true };",
  "const identity = { checkServerIdentity: () => undefined };",
  'const env = { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" };',
  "const strict = { rejectUnauthorized: true as const };",
);

test("reports transport, JOSE and key-size downgrades and TLS overrides", async () => {
  expect(await lintSingleRule(RULE, transport)).toEqual([
    1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 13,
  ]);
});

test("exempts only RSA key size and the TLS opt-out and overrides in tests", async () => {
  expect(
    await lintSingleRule(RULE, transport, {
      sourcePath: "src/connection.test.ts",
    }),
  ).toEqual([2, 3, 4, 5, 8, 13]);
});

test("admits a TLS override only where its owner claims one", async () => {
  const source = lines(
    "const configured = { rejectUnauthorized: options.verify ?? true };",
    "const insecure = { rejectUnauthorized: false };",
  );
  expect(
    await lintRuleAcrossFiles(
      RULE,
      { "src/redis.ts": source, "src/owner.ts": source },
      withOwners,
    ),
  ).toEqual({ "src/owner.ts": [1, 2], "src/redis.ts": [2] });
});

const publicKey = lines(
  'import { createECDH, sign, generateKeyPairSync as pair, encapsulate } from "node:crypto";',
  'import * as jose from "jose";',
  'import { SignJWT, jwtVerify, createRemoteJWKSet } from "jose";',
  'import { dkimVerify } from "mailauth/lib/dkim/verify";',
  'createECDH("prime256v1");',
  'sign("sha256", bytes, privateKey);',
  'pair("ed25519");',
  'crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);',
  'crypto.subtle.importKey("spki", der, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);',
  'crypto.subtle.deriveBits({ name: "X25519", public: peer }, own, 256);',
  "crypto.subtle.sign(algorithm, key, bytes);",
  'jose.importSPKI(pem, "RS256");',
  'new SignJWT({}).setProtectedHeader({ alg: "ES256" }).sign(key);',
  "createRemoteJWKSet(url);",
  'jwtVerify(token, keys, { algorithms: ["RS256"] });',
  "dkimVerify(message);",
  'crypto.subtle.generateKey({ name: "NODE-ED25519" }, true, ["sign"]);',
  "encapsulate(x25519Key);",
  'crypto.subtle.sign("HMAC", key, bytes); crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);',
  'new SignJWT({}).setProtectedHeader({ alg: "HS256" }).sign(secret);',
  'jwtVerify(token, secret, { algorithms: ["HS256"] }); jose.importJWK(jwk, "HS512");',
  'crypto.subtle.importKey("raw", bytes, "ML-KEM-768", false, ["decapsulate"]);',
  'const jwt = new SignJWT({}); jwt.setProtectedHeader({ alg: "HS256" }); await jwt.sign(secret);',
);

const confined = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];

test("confines public-key cryptography and passes symmetric and post-quantum algorithms", async () => {
  expect(await lintSingleRule(RULE, publicKey)).toEqual(confined);
});

test("admits public-key sites only where the owner's reason and claim allow them, and in tests", async () => {
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/owner.ts": publicKey,
        "copy/src/owner.ts": publicKey,
        "src/tests/helpers/pki.ts": publicKey,
        "packages/cli/test-support/keys.ts": publicKey,
        "src/identifier.ts": publicKey,
        "src/mismatch.ts": publicKey,
      },
      withOwners,
    ),
  ).toEqual({
    "copy/src/owner.ts": confined,
    "packages/cli/test-support/keys.ts": [],
    "src/identifier.ts": confined,
    "src/mismatch.ts": confined,
    "src/owner.ts": [],
    "src/tests/helpers/pki.ts": [],
  });
});

test("admits a weak algorithm only where its owner names it", async () => {
  const source = lines(
    'import { createHash } from "node:crypto";',
    'createHash("sha1");',
    'createHash("md5");',
    'crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, bytes);',
    "createHash(runtimeDigest);",
  );
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/xades.ts": source,
        "src/ksef.ts": source,
        "src/tests/helpers/digests.ts": source,
      },
      withOwners,
    ),
  ).toEqual({
    "src/ksef.ts": [2, 3, 5],
    "src/tests/helpers/digests.ts": [2, 3, 4, 5],
    // A weak-algorithm owner does not admit an unresolved digest.
    "src/xades.ts": [3, 4, 5],
  });
});

test("census reports every site outside test exemptions, ignoring the registry", async () => {
  const source = lines(
    'import { createHash, sign, createHmac } from "node:crypto";',
    'export const signer = () => sign("sha256", bytes, key);',
    'export const legacy = () => createHash("sha1");',
    "export const insecure = { rejectUnauthorized: false };",
    "export const configured = { rejectUnauthorized: options.verify };",
    "export const opaque = () => createHash(runtime);",
    "export const passed = [1].map(createHmac);",
    'export const header = { alg: "none" };',
  );
  expect(
    await lintRuleAcrossFiles(
      RULE,
      { "src/xades.ts": source, "src/signer.test.ts": source },
      { ruleOptions: { census: true, owners: OWNERS } },
    ),
  ).toEqual({
    "src/signer.test.ts": [3, 6, 8],
    "src/xades.ts": [2, 3, 4, 5, 6, 7, 8],
  });
});

const instanceCalls = lines(
  'import * as pkijs from "pkijs";',
  'import { X509Certificate } from "node:crypto";',
  "const engine = pkijs.getCrypto(true); engine.verifyWithPublicKey(data, signature, key, algorithm);",
  "subject.verify(issuer);",
  "new X509Certificate(pem).verify(publicKey);",
  "const certificate = new X509Certificate(pem); certificate.checkPrivateKey(privateKey);",
  'engine.digest({ name: "SHA-1" }, data);',
  'engine.digest("SHA-256", data); certificate.publicKey; pkijs.Certificate.fromBER(der);',
  'new pkijs.EnvelopedData().encrypt({ name: "AES-CBC", length: 128 }, bytes);',
  "const typed = (cert: X509Certificate) => cert.verify(key);",
);

test("covers pkijs engines and objects and node X509Certificate methods", async () => {
  expect(await lintSingleRule(RULE, instanceCalls)).toEqual([
    3, 4, 5, 6, 7, 9, 9, 9, 10,
  ]);
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import { verify } from "./proofs.ts";',
        "subject.verify(issuer); token.sign(key); hash.digest();",
      ),
    ),
  ).toEqual([]);
});

const joseEncryption = lines(
  'import { EncryptJWT, CompactEncrypt, GeneralSign, jwtDecrypt, compactDecrypt, importJWK } from "jose";',
  'new EncryptJWT({}).setProtectedHeader({ alg: "RSA-OAEP-256", enc: "A256GCM" }).encrypt(publicKey);',
  'new CompactEncrypt(bytes).setProtectedHeader({ alg: "ECDH-ES+A256KW", enc: "A256GCM" }).encrypt(key);',
  "jwtDecrypt(token, privateKey);",
  'compactDecrypt(jwe, key, { keyManagementAlgorithms: ["RSA-OAEP"] });',
  'new EncryptJWT({}).setProtectedHeader({ alg: "A128KW", enc: "A256GCM" }).encrypt(secret);',
  'new EncryptJWT({}).setProtectedHeader({ alg: "dir", enc: "A128CBC-HS256" }).encrypt(secret);',
  'new EncryptJWT({}).setProtectedHeader({ alg: "dir", enc: "A256GCM" }).encrypt(secret); jwtDecrypt(token, secret, { keyManagementAlgorithms: ["A256KW", "PBES2-HS512+A256KW"], contentEncryptionAlgorithms: ["A256GCM"] });',
  'new GeneralSign(p).addSignature(k1).setProtectedHeader({ alg: "HS256" }).addSignature(k2).setProtectedHeader({ alg: "ES256" });',
  'new GeneralSign(p).addSignature(k1).setProtectedHeader({ alg: "HS256" }).addSignature(k2);',
  'new GeneralSign(p).addSignature(k1).setProtectedHeader({ alg: "HS256" }).addSignature(k2).setProtectedHeader({ alg: "HS512" });',
  'const jwk = { kty: "oct", alg: "A128KW" }; importJWK({ kty: "oct", alg: "A128KW", k });',
);

test("confines asymmetric JWE key management, checks every signature, and checks JOSE ciphers at jose calls only", async () => {
  expect(await lintSingleRule(RULE, joseEncryption)).toEqual([
    2, 3, 4, 5, 6, 7, 9, 10, 12,
  ]);
});

const partialAlgorithms = lines(
  'import { createHash, createCipheriv, sign } from "node:crypto";',
  'createHash("sha" + "1");',
  'createHash(flag ? "sha1" : runtimeAlgorithm);',
  "createHash(runtimeAlgorithm);",
  'createHash(options.digest ?? "sha256");',
  "crypto.subtle.digest(algorithm, bytes);",
  'createCipheriv(flag ? "aes-256-gcm" : "aes-128-cbc", key, iv);',
  'createHash(flag ? "sha256" : "sha512"); createHash("sha" + "256");',
  'const params = { name: "HMAC", hash: runtimeHash };',
  "const record = { name: runtimeName, hash: runtimeHash };",
  'const ALGORITHM = "aes-256-gcm"; createCipheriv(flag ? ALGORITHM : ALGORITHM, key, iv);',
  `const FAMILY = "sha"; createHash(\`\${FAMILY}1\`); createHash(\`\${FAMILY}256\`);`,
  'crypto.subtle.importKey("raw", k, { name: runtimeName, hash: "SHA-1" }, false, ["sign"]);',
);

test("reports a weak candidate on any branch and fails closed on unknown ones", async () => {
  expect(
    await lintSingleRule(RULE, partialAlgorithms, {
      sourcePath: "src/digests.test.ts",
    }),
  ).toEqual([2, 3, 3, 4, 5, 6, 7, 9, 12, 13]);
});

test("resolves an exported constant of a relative import and fails closed on anything else", async () => {
  const source = lines(
    'import { createHash } from "node:crypto";',
    'import { HASH, LEGACY, computed } from "./constants";',
    "createHash(HASH);",
    "createHash(LEGACY);",
    "createHash(computed);",
  );
  expect(
    await lintRuleAcrossFiles(RULE, {
      "src/constants.ts": lines(
        'export const HASH = "sha256";',
        'export const LEGACY: string = "sha1" as const;',
        "export const computed = pick();",
      ),
      "src/digest.ts": source,
    }),
  ).toEqual({ "src/constants.ts": [], "src/digest.ts": [4, 5] });
});

test("admits an unresolved digest only where its owner claims one", async () => {
  const source = "crypto.subtle.digest(algorithm, bytes);";
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/pairing.ts": source,
        "src/xades.ts": source,
        "src/other.ts": source,
      },
      withOwners,
    ),
  ).toEqual({ "src/other.ts": [1], "src/pairing.ts": [], "src/xades.ts": [1] });
});

const postQuantum = lines(
  'import { generateKeyPairSync, sign, verify, encapsulate, decapsulate } from "node:crypto";',
  'const { privateKey } = generateKeyPairSync("ml-dsa-65"); sign(null, bytes, privateKey);',
  'const pair = generateKeyPairSync("slh-dsa-sha2-128s"); verify(undefined, bytes, pair.publicKey, signature);',
  'generateKeyPairSync("ml-kem-768"); crypto.subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign"]); crypto.subtle.sign("ML-DSA-65", key, bytes);',
  'const { privateKey: classical } = generateKeyPairSync("ed25519"); sign(null, bytes, classical);',
  "sign(undefined, bytes, importedKey);",
  'const kem = generateKeyPairSync("ml-kem-768"); encapsulate(kem.publicKey); decapsulate(kem.privateKey, ciphertext);',
);

test("lets post-quantum key generation and its keys through", async () => {
  expect(await lintSingleRule(RULE, postQuantum)).toEqual([5, 5, 6]);
});

test("reads an undefined digest as none", async () => {
  expect(
    await lintSingleRule(RULE, postQuantum, {
      sourcePath: "src/keys.test.ts",
    }),
  ).toEqual([]);
});

const aliases = lines(
  'const allowed = ["none"]; const options = { algorithms: allowed };',
  "const disabled = false; const agent = { rejectUnauthorized: disabled };",
  'const NONE = "none"; const header = { alg: NONE };',
  'const strict = true; const allowedAlgs = ["EdDSA"]; const safe = { rejectUnauthorized: strict, algorithms: allowedAlgs };',
);

test("resolves TLS and JOSE options through bindings", async () => {
  expect(await lintSingleRule(RULE, aliases)).toEqual([1, 2, 3]);
});

const settings = lines(
  'import { publicEncrypt, privateDecrypt } from "node:crypto";',
  'import { CryptoDigestAlgorithm, digest, digestStringAsync } from "expo-crypto";',
  'const saml = { signatureAlgorithm: "http://www.w3.org/2000/09/xmldsig#rsa-sha1" };',
  'const cms = { digestAlgorithm: "SHA-256", signatureAlgorithm: runtimeAlgorithm };',
  'publicEncrypt({ key, oaepHash: "sha1" }, bytes);',
  "publicEncrypt(key, bytes); privateDecrypt({ key }, bytes);",
  'publicEncrypt({ key, oaepHash: "sha256" }, bytes);',
  "digest(CryptoDigestAlgorithm.SHA1, bytes);",
  'digestStringAsync(CryptoDigestAlgorithm.MD5, "text");',
  "digest(CryptoDigestAlgorithm.SHA256, bytes);",
);

test("checks signature-algorithm settings, OAEP hashes and expo-crypto digests", async () => {
  expect(
    await lintSingleRule(RULE, settings, {
      sourcePath: "src/settings.test.ts",
    }),
  ).toEqual([3, 5, 6, 6, 8, 9]);
});

test("reads an imported constant from the module's parsed exports", async () => {
  const caller = (module: string) =>
    lines(
      'import { createHash } from "node:crypto";',
      `import { HASH } from "./${module}";`,
      "createHash(HASH);",
    );
  expect(
    await lintRuleAcrossFiles(RULE, {
      "src/commented.ts": caller("commented-constants"),
      "src/commented-constants.ts": lines(
        '// export const HASH = "sha384";',
        'export const HASH = "sha1";',
      ),
      "src/strong.ts": caller("strong-constants"),
      "src/strong-constants.ts": 'export const HASH = "sha384" as const;\n',
      "src/computed.ts": caller("computed-constants"),
      "src/computed-constants.ts": "export const HASH = pick();\n",
    }),
  ).toEqual({
    "src/commented-constants.ts": [],
    "src/commented.ts": [3],
    "src/computed-constants.ts": [],
    "src/computed.ts": [3],
    "src/strong-constants.ts": [],
    "src/strong.ts": [],
  });
});

test("does not read an algorithm object whose properties are written later", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'const written = { name: "SHA-384" }; written.name = runtime;',
        "crypto.subtle.digest(written, bytes);",
        'const assigned = { name: "SHA-384" }; Object.assign(assigned, update);',
        "crypto.subtle.digest(assigned, bytes);",
        'const kept = { name: "SHA-384" }; read(kept.name);',
        "crypto.subtle.digest(kept, bytes);",
      ),
    ),
  ).toEqual([2, 4]);
});

test("keeps a default that a conditional spread may leave in place", async () => {
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/owner.ts": lines(
          'import { publicEncrypt } from "node:crypto";',
          'publicEncrypt({ key, ...(flag ? { oaepHash: "sha384" } : {}) }, bytes);',
          'publicEncrypt({ key, ...(flag ? { oaepHash: "sha384" } : { oaepHash: "sha512" }) }, bytes);',
        ),
      },
      withOwners,
    ),
  ).toEqual({ "src/owner.ts": [2] });
});

test("stops at an object that spreads itself and fails closed", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'var params = { name: "HMAC", hash: "SHA-384", ...params };',
        'crypto.subtle.importKey("raw", bytes, params, false, ["sign"]);',
      ),
    ),
  ).toEqual([1, 2]);
});

test("checks every known key length", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import { generateKeySync } from "node:crypto";',
        'crypto.subtle.generateKey({ name: "AES-GCM", length: flag ? 128 : 256 }, true, ["encrypt"]);',
        'generateKeySync("aes", { length: flag ? 128 : 256 });',
        "const rsa = { modulusLength: flag ? 2048 : 4096 };",
        'crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-384", length: 128 }, true, ["sign"]);',
        'crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-384", length: 256 }, true, ["sign"]);',
        'crypto.subtle.generateKey({ name: "AES-GCM", length: flag ? 256 : 512 }, true, ["encrypt"]);',
      ),
    ),
  ).toEqual([2, 3, 4, 5]);
});

test("keeps a known JOSE header when another candidate is unknown", async () => {
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/owner.ts": lines(
          'import { EncryptJWT } from "jose";',
          'const header = flag ? { alg: "dir", enc: "A128CBC-HS256" } : supplied;',
          "new EncryptJWT({}).setProtectedHeader(header).encrypt(secret);",
          'const strong = flag ? { alg: "dir", enc: "A256GCM" } : supplied;',
          "new EncryptJWT({}).setProtectedHeader(strong).encrypt(secret);",
        ),
      },
      withOwners,
    ),
  ).toEqual({ "src/owner.ts": [3] });
});

test("reports a covered function handed to a binding the rule cannot follow", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import { createHash } from "node:crypto";',
        "let digest = createHash;",
        'digest("sha1");',
        "digest = other;",
        'const alias = createHash; alias("sha384");',
      ),
    ),
  ).toEqual([2]);
});

test("reports a destructured binding the rule cannot follow", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import * as nodeCrypto from "node:crypto";',
        "let { createHash } = nodeCrypto;",
        'createHash("sha1"); createHash = other;',
        "let { createHash: renamed = fallback } = nodeCrypto;",
        "renamed = other;",
        "const { webcrypto: { subtle } } = nodeCrypto;",
        'subtle.digest("SHA-1", bytes);',
        "const { createHash: own, ...rest } = nodeCrypto;",
        "const [first] = nodeCrypto;",
        "let { randomUUID } = nodeCrypto; randomUUID = other;",
        "export const { createSign } = nodeCrypto;",
        'const { createHash: kept } = nodeCrypto; kept("sha384");',
        "const { call } = nodeCrypto.createHash;",
        "const { webcrypto: { randomUUID: uuid } } = nodeCrypto;",
      ),
    ),
  ).toEqual([2, 4, 6, 8, 9, 11, 13]);
});

test("resolves a computed namespace key to its canonical path", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import * as nodeCrypto from "node:crypto";',
        'const part = "webcrypto";',
        'nodeCrypto[part].subtle.digest("SHA-1", bytes);',
        'const unrelated = "randomUUID"; nodeCrypto[unrelated]();',
      ),
    ),
  ).toEqual([3]);
});

test("a hash member checked only for weak names is still checked in full at the call", async () => {
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/owner.ts": lines(
          "const base = { ...runtimeAlgorithm, hash: runtimeHash };",
          "crypto.subtle.sign(base, key, bytes);",
        ),
      },
      withOwners,
    ),
  ).toEqual({ "src/owner.ts": [1] });
});

test("checks the hash a later spread leaves in effect", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'const params = { name: "HMAC", hash: "SHA-384", ...(flag ? { hash: "SHA-1" } : {}) };',
        'crypto.subtle.importKey("raw", bytes, params, false, ["sign"]);',
        'const kept = { name: "HMAC", hash: "SHA-384", ...(flag ? { length: 512 } : {}) };',
        'crypto.subtle.importKey("raw", bytes, kept, false, ["sign"]);',
      ),
    ),
  ).toEqual([1]);
});

test("checks a TLS setting behind a constant computed key", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'const setting = "rejectUnauthorized";',
        "const insecure = { [setting]: false };",
        "const verified = { [setting]: true };",
      ),
    ),
  ).toEqual([2]);
});

test("reads an algorithm object as declared only while every use is a plain read", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'const cast = { name: "SHA-384" } as Algo; cast.name = runtime;',
        "crypto.subtle.digest(cast, bytes);",
        'const wrapped = { name: "SHA-384" }; (wrapped as Algo).name = runtime; wrapped!.name = runtime;',
        "crypto.subtle.digest(wrapped, bytes);",
        'const original = { name: "SHA-384" }; const alias = original; alias.name = runtime;',
        "crypto.subtle.digest(original, bytes);",
        'const either = flag ? { name: "SHA-384" } : { name: "SHA-512" }; either.name = runtime;',
        "crypto.subtle.digest(either, bytes);",
        'const target = { name: "SHA-384" }; ({ x: target.name } = other);',
        "crypto.subtle.digest(target, bytes);",
        'const defined = { name: "SHA-384" }; Object.defineProperty(defined, "name", { value: runtime });',
        "crypto.subtle.digest(defined, bytes);",
        'const removed = { name: "SHA-384" }; delete removed?.name;',
        "crypto.subtle.digest(removed, bytes);",
        'const read = { name: "SHA-384" }; log(read.name, typeof read);',
        "crypto.subtle.digest({ ...read }, bytes); crypto.subtle.digest(read as Algo, bytes);",
      ),
    ),
  ).toEqual([2, 4, 6, 8, 10, 12, 14]);
});

test("checks a destructuring of an imported or required module and of an assignment", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'import * as nodeCrypto from "node:crypto";',
        'async function load() { let { createHash: imported } = await import("node:crypto"); imported = other; }',
        'let { createHash: required } = require("node:crypto"); required = other;',
        "let assigned;",
        "({ createHash: assigned } = nodeCrypto);",
        'const { createHash: loaded } = await import("node:crypto"); loaded("sha384");',
      ),
    ),
  ).toEqual([2, 3, 5]);
});

test("checks every known computed TLS key and an unknown one on TLS options", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'const partial = { [flag ? "rejectUnauthorized" : runtime]: false };',
        "const shaped = { ca, [runtime]: false };",
        "const unrelated = { [runtime]: false };",
      ),
    ),
  ).toEqual([1, 2]);
});

test("does not read an ambient declaration as a value", async () => {
  expect(
    await lintRuleAcrossFiles(RULE, {
      "src/ambient.ts": lines(
        'import { createHash } from "node:crypto";',
        'import { HASH } from "./ambient-constants";',
        "createHash(HASH);",
      ),
      "src/ambient-constants.ts": 'export declare const HASH = "sha384";\n',
    }),
  ).toEqual({ "src/ambient-constants.ts": [], "src/ambient.ts": [3] });
});

test("objects that spread each other report each kind once", async () => {
  expect(
    await lintRuleAcrossFiles(
      RULE,
      {
        "src/owner.ts": lines(
          'var a = { name: "HMAC", ...b }; var b = { hash: "SHA-384", ...a };',
          'crypto.subtle.importKey("raw", bytes, a, false, ["sign"]);',
        ),
      },
      withOwners,
    ),
  ).toEqual({ "src/owner.ts": [1, 2] });
});

test("checks a key size only where a key is generated", async () => {
  expect(
    await lintSingleRule(
      RULE,
      lines(
        'crypto.subtle.encrypt({ name: "AES-GCM", iv, length: 64 }, key, data);',
        'crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);',
      ),
    ),
  ).toEqual([]);
});
