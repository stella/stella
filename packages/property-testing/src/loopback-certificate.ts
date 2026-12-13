import { panic } from "better-result";
import { createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Base64 } from "@stll/sha256/node";

export type LoopbackCertificate = {
  cert: string;
  key: string;
  /** The key's hash, for `--ignore-certificate-errors-spki-list`. */
  spki: string;
};

/** Make the pair in a directory that never outlives the call. */
const makePems = (host: string): Pick<LoopbackCertificate, "cert" | "key"> => {
  const dir = mkdtempSync(path.join(tmpdir(), "stella-loopback-tls-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  try {
    const made = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "2",
        "-subj",
        `/CN=${host}`,
        "-addext",
        `subjectAltName=DNS:${host}`,
      ],
      { stderr: "ignore", stdout: "ignore" },
    );
    if (made.exitCode !== 0) {
      return panic("openssl could not make the loopback certificate");
    }
    return {
      cert: readFileSync(cert, "utf-8"),
      key: readFileSync(key, "utf-8"),
    };
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
};

/**
 * A self-signed certificate for `host`, so a loopback server can answer a
 * browser over HTTPS under that name. The browser is told to accept this one
 * key; every other certificate is still checked.
 */
export const createLoopbackCertificate = (
  host: string,
): LoopbackCertificate => {
  const pems = makePems(host);
  const spki = createPublicKey(pems.cert).export({
    format: "der",
    type: "spki",
  });
  return { ...pems, spki: sha256Base64(spki) };
};
