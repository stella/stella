import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { CHAT_LOCAL_RUN_STEP_MAX_BYTES } from "@stll/api-contract/chat-local-run-step-output";
import { assertProperty } from "@stll/property-testing";

import {
  AWS_SECRET_KEY,
  CREDENTIALS,
  OPAQUE_TOKEN,
  PRIVATE_KEY_HEADER,
} from "@/api/tests/helpers/credential-fixtures";

import {
  openCredentialStart,
  sanitizeCredentialText,
  sanitizeFeedbackSecrets,
  sanitizeFieldCredentials,
  sanitizeOutputCredentials,
} from "./credential-text";

const REDACTED = "[redacted-secret]";

test("removes echoed credentials and keeps the full surrounding diagnostic", () => {
  const diagnostic = `${"Provider: ".repeat(
    100,
  )}key=fixture-key denied; please check configuration`;
  expect(sanitizeCredentialText(diagnostic, ["fixture-key"]).text).toBe(
    diagnostic.replace("fixture-key", "[redacted-secret]"),
  );
});

test("redacts recognized credential shapes without truncating text", () => {
  for (const key of [
    "sk-ant-usr-fixture",
    "sk-or-v1-fixture",
    "AIzaFixture",
    "hf_fixture",
    `stl_syn_${"a".repeat(43)}`,
  ]) {
    expect(
      sanitizeCredentialText(`Provider rejected ${key}; next step`).text,
    ).toBe("Provider rejected [redacted-secret]; next step");
  }
  expect(sanitizeCredentialText("Bearer fixture-token denied").text).toBe(
    "Bearer [redacted-secret] denied",
  );
});

test("keeps punctuation and noncredential provider identifiers", () => {
  expect(
    sanitizeCredentialText("Provider rejected Bearer fixture-key; retry.", [
      "fixture-key",
    ]).text,
  ).toBe("Provider rejected Bearer [redacted-secret]; retry.");
  expect(sanitizeCredentialText("Bearer fixture-token. Retry.").text).toBe(
    "Bearer [redacted-secret]. Retry.",
  );
  const identifier = "a".repeat(45);
  expect(sanitizeCredentialText(`Project ${identifier} denied`).text).toBe(
    `Project ${identifier} denied`,
  );
  expect(sanitizeFeedbackSecrets(`Project ${identifier} denied`).text).toBe(
    "Project [redacted-secret] denied",
  );
});

test("redacts masked key fragments a provider echoes and credentials in URLs", () => {
  expect(
    sanitizeCredentialText(
      "Incorrect API key provided: sk-proj-****abcd. Also sk-ab…wxyz.",
    ).text,
  ).toBe(
    "Incorrect API key provided: [redacted-secret]. Also [redacted-secret].",
  );
  expect(
    sanitizeCredentialText(
      "Fetching https://fixture-user:fixture-pass@provider.example.test/v1 failed",
    ).text,
  ).toBe("Fetching https://[redacted-secret]@provider.example.test/v1 failed");
  expect(
    sanitizeCredentialText(
      "A task-force reviewed https://provider.example.test",
    ).text,
  ).toBe("A task-force reviewed https://provider.example.test");
});

const COMMIT = "9f2c4e7ab1d05836fe92c7410bd6a358e47f0c19";

/** Text a run on a computer produces or reads that holds no credential. */
const ORDINARY_TEXT = [
  // Locales, names and identifiers that start as a key does.
  'const LOCALES = ["cs-CZ", "sk-SK", "en-GB"]; // sk-SK, sk-Latn-SK',
  "Uložené: sk-rozsudok-najvyssieho-sudu-5Cdo-128-2023.pdf",
  "from huggingface_hub import hf_hub_download, hf_api",
  "npm_config_registry npm_package_version npm_lifecycle_event",
  "export const sk_live_mode = false;",
  "ya29.foo",
  'const ref = "ya29.short_value";',
  "organization.settings.permissions.canManageBilling",
  "com.kancelarhorak.spisovna.dokumenty.PrilohaController",
  // Git, hashes and lockfiles.
  `commit ${COMMIT}`,
  "index 3b18e512dba7..c9d8b2f04e61 100644",
  "sha256:4a5c9e1f7b2d8063ea94c7f105b6d82e3917fa0cbd45826e7139f0a2c64d8be1",
  '"integrity": "sha512-Zk3vQm9sT1xYb7RcNf4LwHe8UaPj2DgKo5MiVz6XtSqBnErJyCuWlOhGdIpAf0+7/9=="',
  "origin  git@github.com:stella/stella.git (fetch)",
  "origin  ssh://git@github.com/stella/stella.git (push)",
  "+  resolved git+ssh://git@github.com/stella/folio.git#4be1d7",
  "4e1c7b52-93ad-4f0e-8b61-2d7f0a9c5e38",
  // Addresses, with other values on the same line.
  '{"web":"https://justice.cz","mail":"podatelna@justice.cz"}',
  "https://justice.cz,podatelna@justice.cz",
  "[web](https://justice.cz), podatelna@justice.cz",
  "http://localhost:3000, admin@kancelar.cz",
  "https://eur-lex.europa.eu/legal-content/CS/TXT/?uri=CELEX:32016R0679",
  "https://registry.npmjs.org/@types/node/-/node-22.1.0.tgz",
  "https://kancelar.cz/sdilet?komu=jana.horakova@kancelar.cz",
  "postgres://$PGUSER:$PGPASSWORD@$PGHOST/spisy",
  // Prose and legal text.
  "The bearer of this instrument is entitled to payment.",
  "Bearer shares (akcie na doručitele) were converted in 2014.",
  "bearer Inhaberschuldverschreibungen",
  "Authorization: bearer token required",
  "Der Inhaber (bearer) gemäß § 793 BGB",
  "Rozsudek Nejvyššího soudu sp. zn. 29 Cdo 2543/2019, ECLI:CZ:NS:2020:29.CDO.2543.2019.1",
  "Smluvní strany: Horák & Syn, s. r. o., IČO 27074358, č. ú. 19-2000145399/0800",
  "§ 2913 odst. 1 zákona č. 89/2012 Sb.",
  "2024-06-11_Smlouva_o_dilo_Horak_v3-final(2).docx",
  // Code about credentials.
  `if (text.includes("${PRIVATE_KEY_HEADER}")) { return parseKey(text); }`,
  `headers: { Authorization: \`Bearer \${token}\` },`,
  'const auth = req.headers["authorization"]?.split(" ")[1];',
];

/** How files, shells and services write a secret access key beside its name. */
const SECRET_KEY_LINES: readonly ((key: string) => string)[] = [
  (key) => `aws_secret_access_key = ${key}`,
  (key) => `export AWS_SECRET_ACCESS_KEY="${key}"`,
  (key) => `PROD_AWS_SECRET_ACCESS_KEY=${key}`,
  (key) => `aws configure set aws_secret_access_key ${key}`,
  (key) => `{"SecretAccessKey": "${key}"}`,
  (key) => JSON.stringify(JSON.stringify({ SecretAccessKey: key })),
  (key) => `{ secretAccessKey: '${key}' }`,
  (key) => `<SecretAccessKey>${key}</SecretAccessKey>`,
  (key) => `Secret access key: ${key}.`,
  (key) => `Secret access key: ${key}.Next sentence`,
  (key) => JSON.stringify(`ok\nAWS_SECRET_ACCESS_KEY=${key}`),
  (key) => JSON.stringify(`ok\nSecretAccessKey=${key}`),
  (key) => JSON.stringify(`ok\r\nsecretAccessKey: ${key}`),
  (key) => `\u001B[31mAWS_SECRET_ACCESS_KEY=${key}`,
];

describe("credentials in ordinary output", () => {
  test("text without one stays as it is", () => {
    for (const text of ORDINARY_TEXT) {
      expect(sanitizeOutputCredentials(text)).toBe(text);
    }
    const diff = [
      "--- a/apps/web/src/i18n/locales.ts",
      "+++ b/apps/web/src/i18n/locales.ts",
      "@@ -1,3 +1,3 @@",
      ...ORDINARY_TEXT.map((line) => `-${line}`),
      ...ORDINARY_TEXT.map((line) => `+${line}`),
    ].join("\n");
    expect(sanitizeOutputCredentials(diff)).toBe(diff);
  });

  test("every recognized shape is removed, wherever output puts it", () => {
    for (const credential of Object.values(CREDENTIALS)) {
      const inJson = JSON.stringify({ line: `a\n${credential}\nb` });
      const around: [string, string][] = [
        ["", ""],
        ["-", ""],
        ["+KEY=", "\n"],
        ["\u001B[32m", "\u001B[0m"],
        ['key: "', '",'],
        ["(", ")."],
      ];
      for (const [before, after] of around) {
        expect(
          sanitizeOutputCredentials(`${before}${credential}${after}`),
        ).toBe(`${before}${REDACTED}${after}`);
      }
      const masked = sanitizeOutputCredentials(inJson);
      expect(JSON.parse(masked)).toEqual({ line: `a\n${REDACTED}\nb` });
    }
  });

  test("redacts Google OAuth access tokens while preserving punctuation and short strings", () => {
    const token = CREDENTIALS.googleOAuth;
    expect(sanitizeOutputCredentials(token)).toBe(REDACTED);
    expect(sanitizeOutputCredentials(`Token ${token}. Next step.`)).toBe(
      `Token ${REDACTED}. Next step.`,
    );
    expect(
      sanitizeOutputCredentials(JSON.stringify({ access_token: token })),
    ).toBe(JSON.stringify({ access_token: REDACTED }));

    for (const benign of [
      "ya29.foo",
      "ya29.short-token",
      `ya29.${"a".repeat(19)}.`,
    ]) {
      expect(sanitizeOutputCredentials(benign)).toBe(benign);
    }

    const prefixCut = `access_token=${token.slice(0, 14)}`;
    expect(openCredentialStart(prefixCut)).toBe("access_token=".length);
    expect(openCredentialStart("ref=ya29.")).toBe("ref=".length);
    expect(openCredentialStart("ref=ya29X")).toBe("ref=ya29X".length);
  });

  test("a header's or a URL's credential goes and what names it stays", () => {
    const basic = Buffer.from("jana:h7Kd2mQ9").toString("base64");
    const password = OPAQUE_TOKEN.slice(0, 12);
    for (const [text, expected] of [
      [`> Authorization: Basic ${basic}`, `> Authorization: Basic ${REDACTED}`],
      [
        `{"authorization":"Bearer ${OPAQUE_TOKEN}"}`,
        `{"authorization":"Bearer ${REDACTED}"}`,
      ],
      [`bearer ${OPAQUE_TOKEN}.`, `bearer ${REDACTED}.`],
      [
        `postgres://spis:${password}@db.kancelar.cz:5432/spisy`,
        `postgres://${REDACTED}@db.kancelar.cz:5432/spisy`,
      ],
      [
        `https://${OPAQUE_TOKEN}@github.com/stella/stella.git`,
        `https://${REDACTED}@github.com/stella/stella.git`,
      ],
    ] as const) {
      expect(sanitizeOutputCredentials(text)).toBe(expected);
    }
  });

  test("a secret access key goes and the name beside it stays", () => {
    for (const line of SECRET_KEY_LINES) {
      expect(sanitizeOutputCredentials(line(AWS_SECRET_KEY))).toBe(
        line(REDACTED),
      );
    }
    for (const benign of [
      AWS_SECRET_KEY,
      `integrity ${AWS_SECRET_KEY}`,
      `secret_access_key = ${COMMIT}`,
      "const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;",
      `secret_access_key = ${AWS_SECRET_KEY}${AWS_SECRET_KEY}`,
    ]) {
      expect(sanitizeOutputCredentials(benign)).toBe(benign);
    }
  });

  test("a field's name marks the secret access key it holds", () => {
    for (const name of ["SecretAccessKey", "PROD_AWS_SECRET_ACCESS_KEY"]) {
      expect(sanitizeFieldCredentials(name, AWS_SECRET_KEY)).toBe(REDACTED);
      expect(sanitizeFieldCredentials(name, "set in the console")).toBe(
        "set in the console",
      );
    }
    expect(sanitizeFieldCredentials("checksum", AWS_SECRET_KEY)).toBe(
      AWS_SECRET_KEY,
    );
    expect(sanitizeFieldCredentials("line", CREDENTIALS.github)).toBe(REDACTED);
  });

  test("a field loses what the JSON it is streamed as loses", () => {
    const names = [
      "SecretAccessKey",
      "prod-aws-secret-access-key",
      "aws.secret_access_key",
      "notasecretaccesskey",
      "title",
      "SecretAccessKey\\",
      "x\bSecretAccessKey",
      `SecretAccessKey=${AWS_SECRET_KEY} SecretAccessKey`,
    ];
    const values = [
      AWS_SECRET_KEY,
      `${AWS_SECRET_KEY}\n`,
      `${AWS_SECRET_KEY}.ts`,
      ` ${AWS_SECRET_KEY}`,
      `SecretAccessKey: ${AWS_SECRET_KEY}`,
      COMMIT,
    ];
    for (const name of names) {
      for (const value of values) {
        // The field's own name may be masked too, so only the values compare.
        expect([sanitizeFieldCredentials(name, value)]).toEqual(
          Object.values(
            JSON.parse(
              sanitizeOutputCredentials(JSON.stringify({ [name]: value })),
            ),
          ),
        );
      }
    }
    expect(
      sanitizeFieldCredentials("aws.secret_access_key", `${AWS_SECRET_KEY}\n`),
    ).toBe(`${REDACTED}\n`);
  });

  test("text that can no longer be a secret access key is not held back", () => {
    const text = `secret_access_key = ${"Aa".repeat(40)}`;
    expect(openCredentialStart(text)).toBe(text.length);
  });

  test("redacting redacted text changes nothing", async () => {
    const pieces = fc.constantFrom(
      ...Object.values(CREDENTIALS),
      ...ORDINARY_TEXT,
      `Bearer ${OPAQUE_TOKEN}`,
      ...SECRET_KEY_LINES.map((line) => line(AWS_SECRET_KEY)),
      "https://",
      "Authorization: ",
      "Bearer ",
      ":",
      "@",
      "-",
      " ",
      "\n",
    );
    await assertProperty(
      "redacting redacted text changes nothing",
      fc.property(fc.array(pieces, { maxLength: 8 }), (parts) => {
        const once = sanitizeOutputCredentials(parts.join(""));
        expect(sanitizeOutputCredentials(once)).toBe(once);
      }),
    );
  });

  test("a text's settled start reads the same whatever follows it", async () => {
    const pieces = fc.constantFrom(
      ...Object.values(CREDENTIALS),
      ...ORDINARY_TEXT,
      `Authorization: Bearer ${OPAQUE_TOKEN}`,
      ...SECRET_KEY_LINES.map((line) => line(AWS_SECRET_KEY)),
      `https://spis:${OPAQUE_TOKEN}@db.kancelar.cz`,
      " ",
      "\n",
    );
    await assertProperty(
      "a text's settled start reads the same whatever follows it",
      fc.property(
        fc.array(pieces, { minLength: 1, maxLength: 5 }),
        fc.nat(),
        (parts, at) => {
          const text = parts.join(" ");
          const read = text.slice(0, at % (text.length + 1));
          const start = openCredentialStart(read);
          expect(
            sanitizeOutputCredentials(text.slice(0, start)) +
              sanitizeOutputCredentials(text.slice(start)),
          ).toBe(sanitizeOutputCredentials(text));
        },
      ),
      { numRuns: 1000 },
    );
  });

  test("the largest step text is read within one test's time", () => {
    // Each repeats what a shape begins with, so a pattern that rescans what
    // it already read would take minutes and run into the test's timeout.
    const seeds = [
      "a-",
      "sk-",
      "sk-a",
      "://a:",
      "eyJhbG.",
      "ya29.a ",
      "[0;",
      PRIVATE_KEY_HEADER,
      "authorization: ",
      "bearer ",
      "secret_access_key=",
      "aws_secret ",
      " ",
    ];
    for (const seed of seeds) {
      const text = seed.repeat(
        Math.floor(CHAT_LOCAL_RUN_STEP_MAX_BYTES.text / seed.length),
      );
      expect(sanitizeOutputCredentials(text)).toBe(text);
      expect(openCredentialStart(text)).toBeLessThanOrEqual(text.length);
    }
  });
});
