import { expect, test } from "bun:test";
import { createPrivateKey, X509Certificate } from "node:crypto";

import { sha256Base64 } from "@stll/sha256/node";

import { createLoopbackCertificate } from "./loopback-certificate.ts";

const HOST = "files.library.example";

test("the certificate names only its host and carries the key it is served with", () => {
  const { cert, key, spki } = createLoopbackCertificate(HOST);
  const parsed = new X509Certificate(cert);

  expect(parsed.checkHost(HOST)).toBe(HOST);
  expect(parsed.checkHost("other.library.example")).toBeUndefined();
  expect(parsed.checkPrivateKey(createPrivateKey(key))).toBe(true);
  expect(spki).toBe(
    sha256Base64(parsed.publicKey.export({ format: "der", type: "spki" })),
  );
});
