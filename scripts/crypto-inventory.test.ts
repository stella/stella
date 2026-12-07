import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CRYPTO_ALGORITHM_OWNERS,
  type CryptoOwner,
} from "./crypto-algorithm-owners.ts";
import { type CensusSite, censusSites, reconcile } from "./crypto-inventory.ts";

const at = (file: string, line = 1) => ({
  path: file,
  line,
  site: "signProof",
  api: "jose.SignJWT",
});

type OwnedKind = Exclude<CensusSite["kind"], "weak-algorithm" | "violation">;

const site = (kind: OwnedKind, file: string, line = 1): CensusSite =>
  kind === "public-key"
    ? { ...at(file, line), kind, algorithm: "ES256" }
    : { ...at(file, line), kind };

const weakSite = (file: string, algorithm = "SHA-1"): CensusSite => ({
  ...at(file),
  kind: "weak-algorithm",
  algorithm,
});

const violation = (file: string): CensusSite => ({
  ...at(file),
  kind: "violation",
  detail: "alg none",
});

const owners = (
  entries: Readonly<Record<string, CryptoOwner>>,
): Readonly<Record<string, CryptoOwner>> => entries;

test("registered sites reconcile", () => {
  expect(
    reconcile(
      [
        site("public-key", "src/push.ts"),
        site("public-key", "src/push.ts", 9),
        weakSite("src/xades.ts"),
        site("unresolved-digest", "src/pairing.ts"),
        site("tls-override", "src/redis.ts"),
      ],
      owners({
        "src/push.ts": {
          reason: "external-protocol",
          counterpart: "Counterparty",
          sites: ["public-key"],
          weakAlgorithms: [],
        },
        "src/xades.ts": {
          reason: "legacy-verification",
          counterpart: "Counterparty",
          sites: [],
          weakAlgorithms: ["SHA-1"],
        },
        "src/pairing.ts": {
          reason: "legacy-verification",
          counterpart: "Counterparty",
          sites: ["unresolved-digest"],
          weakAlgorithms: [],
        },
        "src/redis.ts": {
          reason: "operator-tls-opt-out",
          counterpart: "Counterparty",
          sites: ["tls-override"],
          weakAlgorithms: [],
        },
      }),
    ),
  ).toEqual([]);
});

test("a site needs an owner that claims its kind under a reason that admits it", () => {
  expect(
    reconcile(
      [
        site("public-key", "src/new.ts"),
        site("unresolved-digest", "src/xades.ts"),
        weakSite("src/xades.ts", "MD5"),
        weakSite("src/xades.ts"),
        site("indirect-use", "src/dedupe.ts"),
        violation("src/xades.ts"),
      ],
      owners({
        "src/xades.ts": {
          reason: "legacy-verification",
          counterpart: "Counterparty",
          sites: [],
          weakAlgorithms: ["SHA-1"],
        },
        "src/dedupe.ts": {
          reason: "persisted-identifier",
          counterpart: "Counterparty",
          // @ts-expect-error The type forbids this claim; the check repeats it.
          sites: ["indirect-use"],
          weakAlgorithms: [],
        },
      }),
    ),
  ).toEqual([
    expect.stringContaining("Unregistered public-key: src/new.ts:1"),
    expect.stringContaining("Unregistered unresolved-digest: src/xades.ts:1"),
    expect.stringContaining("Unregistered MD5: src/xades.ts:1"),
    expect.stringContaining("Unregistered indirect-use: src/dedupe.ts:1"),
    expect.stringContaining("Not admissible: src/xades.ts:1"),
    expect.stringContaining(
      "Owner reason mismatch: src/dedupe.ts claims `indirect-use`",
    ),
  ]);
});

test("an owner without a remaining site of a claimed kind or algorithm is stale", () => {
  expect(
    reconcile(
      [weakSite("src/xades.ts")],
      owners({
        "src/gone.ts": {
          reason: "awaiting-pq-library",
          counterpart: "Counterparty",
          sites: ["public-key"],
          weakAlgorithms: [],
        },
        "src/xades.ts": {
          reason: "external-protocol",
          counterpart: "Counterparty",
          sites: ["unresolved-cipher"],
          weakAlgorithms: ["SHA-1", "MD5"],
        },
        "src/empty.ts": {
          reason: "hardware-bound",
          counterpart: "Counterparty",
          sites: [],
          weakAlgorithms: [],
        },
      }),
    ),
  ).toEqual([
    expect.stringContaining("Stale owner: src/gone.ts has no `public-key`"),
    expect.stringContaining(
      "Stale owner: src/xades.ts has no `unresolved-cipher`",
    ),
    expect.stringContaining("Stale owner: src/xades.ts no longer uses MD5"),
    expect.stringContaining("Empty owner: src/empty.ts"),
  ]);
});

// timeout: lints a temporary tree with a fresh oxlint process.
test("the census sees suppressed sites and reads relative constants", () => {
  const root = mkdtempSync(path.join(tmpdir(), "crypto-census-test-"));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write(
    "src/digest.ts",
    [
      'import { createHash, sign } from "node:crypto";',
      'import { HASH } from "./constants";',
      "// oxlint-disable-next-line crypto-algorithm-policy/crypto-algorithm-policy -- hidden from lint",
      'export const legacy = () => createHash("sha1");',
      "export const named = () => createHash(HASH);",
      "export const signer = () => sign(null, bytes, key);",
      'export const header = { alg: "none" };',
    ].join("\n"),
  );
  write("src/constants.ts", 'export const HASH = "sha256";\n');
  write("src/plain.ts", "export const unrelated = 1;\n");
  try {
    const sites = censusSites({
      root,
      files: ["src/digest.ts", "src/plain.ts"],
    });
    expect(
      sites.map(({ kind, line, site: name }) => ({ kind, line, name })),
    ).toEqual([
      { kind: "weak-algorithm", line: 4, name: "legacy" },
      { kind: "public-key", line: 6, name: "signer" },
      { kind: "violation", line: 7, name: "header" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// The gate itself: every crypto site in the checkout reconciles with the
// registry.
// timeout: lints every tracked source that mentions cryptography.
test("the repository's crypto sites reconcile with the owner registry", () => {
  expect(reconcile(censusSites(), CRYPTO_ALGORITHM_OWNERS)).toEqual([]);
}, 600_000);
