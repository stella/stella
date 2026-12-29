import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { QUERY_EXPANSION_MODES } from "../apps/api/src/lib/legal-search/query-expansion-mode";
import { SECRET_EXAMPLES } from "../packages/runtime-mode/src/secret-examples.generated";
import {
  ENV_CATALOG,
  ENV_CREDENTIAL_CLASSIFICATION,
  ENV_CREDENTIAL_KIND,
  ENV_EXPOSURE,
  ENV_OWNER,
  ENV_REQUIREMENT,
  requirementFor,
  WEB_ENV_SCHEMA,
} from "./env-catalog";
import {
  doctorEnvFileNames,
  findEnvNameReads,
  findEnvUsages,
  findWebBuildArgGaps,
  formatEnvIssue,
  formatEnvValue,
  formatWebBuildArgGap,
  isIgnoredAuditPath,
  normalizeEmptyEnvironment,
  parseEnvLayers,
  parseEnvText,
  parseWebBuildContract,
  renderApiEnvExample,
  renderCollabEnvExample,
  renderSecretExamples,
  renderWebBuildContract,
  renderWebEnvExample,
  resolveDoctorMode,
  resolveDoctorProcessEnvironment,
  trackedEnvFilesWithLocalDevOptIn,
  uncatalogedUsagesIn,
  unreadEnvKeyFailures,
  validateDoctorEnvironment,
} from "./env-tool";

describe("tracked env files", () => {
  test("never carry the local development opt-in", () => {
    expect(trackedEnvFilesWithLocalDevOptIn()).toEqual([]);
  });
});

describe("generated environment examples", () => {
  test("every catalog entry declares a credential classification", () => {
    const classifications = new Map(
      Object.entries(ENV_CREDENTIAL_CLASSIFICATION),
    );
    expect(ENV_CATALOG.length).toBeGreaterThan(0);
    expect(
      [...new Set(ENV_CATALOG.map(({ name }) => name))].toSorted(),
    ).toEqual([...classifications.keys()].toSorted());
    for (const entry of ENV_CATALOG) {
      expect(Object.values(ENV_CREDENTIAL_KIND)).toContain(
        entry.credentialKind,
      );
      expect(classifications.get(entry.name)).toBe(entry.credentialKind);
    }
  });

  test("every runtime example has an explicit credential classification", () => {
    for (const [name, example] of Object.entries(SECRET_EXAMPLES)) {
      const entries = ENV_CATALOG.filter((entry) => entry.name === name);
      expect(entries.length).toBeGreaterThan(0);
      expect(
        entries.every(
          (entry) =>
            entry.credentialKind === ENV_CREDENTIAL_KIND.credential &&
            entry.example === example,
        ),
      ).toBe(true);
      expect(example).not.toBe("");
    }
  });

  test("runtime examples match the catalog", () => {
    expect(
      readFileSync(
        new URL(
          "../packages/runtime-mode/src/secret-examples.generated.ts",
          import.meta.url,
        ),
        "utf-8",
      ),
    ).toBe(renderSecretExamples());
  });

  test("contain every schema entry exactly once", () => {
    const examples = {
      api: renderApiEnvExample(),
      collab: renderCollabEnvExample(),
      web: renderWebEnvExample(),
    };

    for (const entry of ENV_CATALOG) {
      let example = examples.api;
      if (entry.owner === ENV_OWNER.web) {
        example = examples.web;
      } else if (entry.owner === ENV_OWNER.collab) {
        example = examples.collab;
      }
      const matches = example.match(new RegExp(`^#? ?${entry.name}=`, "gmu"));
      expect(matches).toHaveLength(1);
    }
  });

  test("groups component database settings in the database section", () => {
    const example = renderApiEnvExample();
    const databaseSection = example.slice(
      example.indexOf("# --- Database"),
      example.indexOf("# --- Storage and legal search"),
    );
    for (const name of [
      "DB_HOST",
      "DB_NAME",
      "DB_PASSWORD",
      "DB_PORT",
      "DB_SSLMODE",
      "DB_USER",
    ]) {
      expect(databaseSection).toContain(name);
    }
  });

  test("classifies every browser variable as public", () => {
    const webEntries = ENV_CATALOG.filter(
      ({ owner }) => owner === ENV_OWNER.web,
    );
    expect(
      webEntries.every(({ exposure }) => exposure === ENV_EXPOSURE.public),
    ).toBe(true);
  });

  test("classifies collaboration credentials as secrets", () => {
    for (const name of [
      "STELLA_COLLAB_REDIS_URL",
      "STELLA_COLLAB_SERVICE_TOKEN",
    ]) {
      expect(ENV_CATALOG.find((entry) => entry.name === name)?.exposure).toBe(
        ENV_EXPOSURE.secret,
      );
    }
  });

  test("the Exa switch is internal configuration", () => {
    expect(
      ENV_CATALOG.find(({ name }) => name === "WEB_EXA_ENABLED"),
    ).toMatchObject({
      credentialKind: ENV_CREDENTIAL_KIND.notCredential,
      exposure: ENV_EXPOSURE.internal,
    });
  });

  test("classifies every server picklist setting as internal", () => {
    const picklistEntries = ENV_CATALOG.filter(({ owner, schema }) => {
      const inner =
        schema.type === "optional" && "wrapped" in schema
          ? schema.wrapped
          : schema;
      return (
        owner !== ENV_OWNER.web &&
        v.is(v.object({ type: v.literal("picklist") }), inner)
      );
    });
    expect(picklistEntries.map(({ name }) => name)).toContain(
      "CORPUS_INDEX_QUERY_VARIANT",
    );
    for (const { credentialKind, exposure, name } of picklistEntries) {
      expect({ credentialKind, exposure, name }).toEqual({
        credentialKind: ENV_CREDENTIAL_KIND.notCredential,
        exposure: ENV_EXPOSURE.internal,
        name,
      });
    }
  });

  test("derives requirements without executing schema transforms", () => {
    let transformExecuted = false;
    const schema = v.pipe(
      v.optional(v.string()),
      v.transform((value) => {
        transformExecuted = true;
        return value;
      }),
    );

    expect(requirementFor(schema)).toBe(ENV_REQUIREMENT.optional);
    expect(transformExecuted).toBe(false);
  });

  test("preserves conditional requirements from runtime invariants", () => {
    const sesRegion = ENV_CATALOG.find(({ name }) => name === "SES_REGION");
    expect(sesRegion?.requirement).toBe(ENV_REQUIREMENT.conditional);
    expect(sesRegion?.requirementNote).toBe("EMAIL_PROVIDER is ses");
    expect(renderApiEnvExample()).toContain(
      "Conditionally required when EMAIL_PROVIDER is ses.",
    );
  });
});

describe("environment file parsing", () => {
  test("matches Bun comments, quoting, and variable expansion", () => {
    expect(
      parseEnvText(
        [
          'ACTIVE="value # preserved"',
          "# SECRET=hidden",
          "export EMPTY=''",
          "SMTP_PORT=1025 # local relay",
          "PORT_PREFIX=54",
          `DB_PORT=\${PORT_PREFIX}32`,
          "AMBIENT_PORT=$PGPORT",
          String.raw`LITERAL=\$PGPORT`,
          `DEFAULT_PORT=\${MISSING_PORT:-5432}`,
          "EMPTY_VALUE=",
          `EMPTY_DEFAULT=\${EMPTY_VALUE:-5433}`,
          `SET_DEFAULT=\${PGPORT:-5432}`,
        ].join("\n"),
        { PGPORT: "6432" },
      ),
    ).toEqual({
      ACTIVE: "value # preserved",
      AMBIENT_PORT: "6432",
      DB_PORT: "5432",
      DEFAULT_PORT: "5432",
      EMPTY: "",
      EMPTY_DEFAULT: "",
      EMPTY_VALUE: "",
      LITERAL: "$PGPORT",
      PORT_PREFIX: "54",
      SET_DEFAULT: "6432",
      SMTP_PORT: "1025",
    });
  });

  test("matches Bun nested fallback expansion", () => {
    expect(
      parseEnvText(`DB_PORT=\${MISSING_PORT:-\${PGPORT:-5432}}`, {
        PGPORT: "6432",
      }),
    ).toEqual({ DB_PORT: "6432" });
  });

  test("matches Bun consecutive-dollar expansion", () => {
    const dollars = String.fromCodePoint(36);
    expect(
      parseEnvText(
        [
          "VALUE=resolved",
          `RUN=${dollars.repeat(32)}`,
          `PREFIX=${dollars.repeat(3)}VALUE`,
          `SUFFIX=${dollars}VALUE${dollars.repeat(4)}`,
          String.raw`ESCAPED=\$$$VALUE`,
        ].join("\n"),
        {},
      ),
    ).toEqual({
      ESCAPED: "$$resolved",
      PREFIX: "$$resolved",
      RUN: dollars.repeat(32),
      SUFFIX: `resolved${dollars.repeat(4)}`,
      VALUE: "resolved",
    });
  });

  test("delegates punctuation expansion to Bun", () => {
    expect(
      parseEnvText(`SECRET=${`${String.fromCodePoint(36)}-`.repeat(16)}`, {}),
    ).toEqual({ SECRET: `${String.fromCodePoint(36)}-`.repeat(16) });
  });

  test("matches runtime dotenv precedence and final-value expansion", () => {
    expect(doctorEnvFileNames({ app: "api", mode: "production" })).toEqual([
      ".env",
      ".env.production",
      ".env.local",
      ".env.production.local",
    ]);
    expect(doctorEnvFileNames({ app: "web", mode: "production" })).toEqual([
      ".env",
      ".env.local",
      ".env.production",
      ".env.production.local",
    ]);
    expect(doctorEnvFileNames({ app: "api", mode: undefined })).toEqual([
      ".env",
      ".env.local",
    ]);
    expect(
      resolveDoctorMode({
        app: "web",
        nodeEnv: undefined,
        requestedMode: undefined,
      }),
    ).toBe("development");
    expect(
      resolveDoctorMode({
        app: "web",
        nodeEnv: "production",
        requestedMode: undefined,
      }),
    ).toBe("production");
    expect(
      resolveDoctorMode({
        app: "web",
        nodeEnv: "production",
        requestedMode: "test",
      }),
    ).toBe("test");
    expect(
      parseEnvLayers(
        [
          "VALUE=base\nFROM_BASE=$VALUE",
          "VALUE=mode\nFROM_MODE=$VALUE",
          "VALUE=local\nFROM_LOCAL=$VALUE",
          "VALUE=mode-local",
        ],
        {},
      ),
    ).toEqual({
      FROM_BASE: "mode-local",
      FROM_LOCAL: "mode-local",
      FROM_MODE: "mode-local",
      VALUE: "mode-local",
    });
    const doctorProcessEnvironment = resolveDoctorProcessEnvironment({
      environment: { NODE_ENV: "development" },
      mode: "production",
    });
    expect(
      parseEnvText("EXPANDED_MODE=$NODE_ENV", doctorProcessEnvironment),
    ).toEqual({ EXPANDED_MODE: "production" });
  });
});

describe("environment doctor output", () => {
  const validApiInput = () => parseEnvText(renderApiEnvExample(), {});

  test("checks runtime examples in API and collaboration configurations", () => {
    for (const app of ["api", "collab"] as const) {
      const input =
        app === "api"
          ? validApiInput()
          : parseEnvText(renderCollabEnvExample(), {});
      const strict = validateDoctorEnvironment({
        app,
        input,
        mode: "production",
      });
      expect(strict.status).toBe("invalid");
      if (strict.status === "invalid") {
        expect(
          strict.issues.some((issue) =>
            issue.includes("must use configured values"),
          ),
        ).toBe(true);
      }
      expect(
        validateDoctorEnvironment({ app, input, mode: "development" }).status,
      ).toBe("valid");
    }
  });

  test("never renders cataloged secret values", () => {
    const secretEntry = ENV_CATALOG.find(
      ({ exposure }) => exposure === ENV_EXPOSURE.secret,
    );
    expect(secretEntry).toBeDefined();
    if (!secretEntry) {
      return;
    }
    expect(formatEnvValue(secretEntry, "do-not-print-this")).toBe("<redacted>");
  });

  test("does not echo invalid non-public values in validation errors", () => {
    const secret = "actual-secret-value";
    for (const key of [
      "CORPUS_INDEX_Q09_ENDPOINT",
      "DATABASE_URL",
      "UNKNOWN_KEY",
    ]) {
      const result = v.safeParse(
        v.object({ [key]: v.pipe(v.string(), v.url()) }),
        { [key]: secret },
      );
      expect(result.success).toBe(false);
      if (result.success) {
        continue;
      }
      const issue = result.issues.at(0);
      expect(issue).toBeDefined();
      if (!issue) {
        continue;
      }
      expect(formatEnvIssue(issue)).not.toContain(secret);
    }
  });

  test("normalizes empty schema values after database URL resolution", () => {
    expect(
      normalizeEmptyEnvironment({
        DB_PASSWORD: "",
        DB_SSLMODE: "",
        EMAIL_PROVIDER: "",
      }),
    ).toEqual({
      DB_PASSWORD: "",
      DB_SSLMODE: undefined,
      EMAIL_PROVIDER: undefined,
    });
  });

  test("accepts database component settings when DATABASE_URL is absent", () => {
    const input = validApiInput();
    delete input["DATABASE_URL"];
    Object.assign(input, {
      DB_HOST: "localhost",
      DB_NAME: "stella",
      DB_PASSWORD: "",
      DB_PORT: "5432",
      DB_SSLMODE: "require",
      DB_USER: "postgres",
    });

    const result = validateDoctorEnvironment({
      app: "api",
      input,
      mode: "development",
    });
    expect(result.status).toBe("valid");
    expect(result.values["DATABASE_URL"]).toBe(
      "postgres://postgres:@localhost:5432/stella?sslmode=require",
    );
  });

  test("rejects a placeholder database component by name", () => {
    const input = validApiInput();
    delete input["DATABASE_URL"];
    Object.assign(input, {
      DB_HOST: "localhost",
      DB_NAME: "stella",
      DB_PASSWORD: "PLACEHOLDER_SET_ME",
      DB_PORT: "5432",
      DB_SSLMODE: "require",
      DB_USER: "postgres",
    });

    const result = validateDoctorEnvironment({
      app: "api",
      input,
      mode: "development",
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(
        "DB_PASSWORD must be set to a real value; the configured value is a placeholder.",
      );
    }
  });

  test("ignores placeholder components when DATABASE_URL is supplied", () => {
    const input = validApiInput();
    Object.assign(input, {
      DB_HOST: "localhost",
      DB_NAME: "stella",
      DB_PASSWORD: "PLACEHOLDER_SET_ME",
      DB_PORT: "5432",
      DB_USER: "UNCONFIGURED",
    });

    const result = validateDoctorEnvironment({
      app: "api",
      input,
      mode: "development",
    });
    expect(result.status).toBe("valid");
  });

  test("defaults the SSL mode when the component holds a placeholder", () => {
    const input = validApiInput();
    delete input["DATABASE_URL"];
    Object.assign(input, {
      DB_HOST: "localhost",
      DB_NAME: "stella",
      DB_PASSWORD: "postgres",
      DB_PORT: "5432",
      DB_SSLMODE: "UNCONFIGURED",
      DB_USER: "postgres",
    });

    const result = validateDoctorEnvironment({
      app: "api",
      input,
      mode: "development",
    });
    expect(result.status).toBe("valid");
    expect(result.values["DATABASE_URL"]).toBe(
      "postgres://postgres:postgres@localhost:5432/stella?sslmode=require",
    );
  });

  // The collab runtime hands raw values to createEnv, so the doctor must not
  // read a placeholder there as an unset value and report the default.
  test("reports a collab placeholder exactly as the collab runtime does", () => {
    const result = validateDoctorEnvironment({
      app: "collab",
      input: {
        STELLA_API_URL: "https://api.example.com",
        STELLA_COLLAB_MODE: "UNCONFIGURED",
        STELLA_COLLAB_SERVICE_TOKEN: "x".repeat(32),
      },
    });

    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues.join(" ")).toContain("STELLA_COLLAB_MODE");
    }
  });

  test("flags single-process collab outside local development", () => {
    const input = {
      STELLA_API_URL: "https://api.example.com",
      STELLA_COLLAB_MODE: "single-process",
      STELLA_COLLAB_SERVICE_TOKEN: "x".repeat(32),
    };
    const strict = validateDoctorEnvironment({ app: "collab", input });
    const development = validateDoctorEnvironment({
      app: "collab",
      input,
      mode: "development",
    });

    expect(strict.status).toBe("invalid");
    if (strict.status === "invalid") {
      expect(strict.issues.join(" ")).toContain(
        "STELLA_COLLAB_MODE=single-process is only supported in local development",
      );
    }
    expect(development.status).toBe("valid");
  });

  test("defaults an empty database SSL mode like API startup", () => {
    const input = validApiInput();
    delete input["DATABASE_URL"];
    Object.assign(input, {
      DB_HOST: "localhost",
      DB_NAME: "stella",
      DB_PASSWORD: "",
      DB_PORT: "5432",
      DB_SSLMODE: "",
      DB_USER: "postgres",
    });

    const result = validateDoctorEnvironment({
      app: "api",
      input,
      mode: "development",
    });
    expect(result.status).toBe("valid");
    expect(result.values["DATABASE_URL"]).toBe(
      "postgres://postgres:@localhost:5432/stella?sslmode=require",
    );
  });

  test("rejects a non-PostgreSQL case-law database URL", () => {
    const result = validateDoctorEnvironment({
      app: "api",
      input: {
        ...validApiInput(),
        PUBLIC_LAW_DATABASE_URL:
          "https://db.example.com/stella?sslmode=require",
      },
    });

    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(
        "PUBLIC_LAW_DATABASE_URL: invalid secret value.",
      );
    }
  });

  test("accepts a public-law database in local development", () => {
    const url =
      "postgres://public_law_reader:password@db.example.com:5432/stella?sslmode=require";
    const result = validateDoctorEnvironment({
      app: "api",
      input: {
        ...validApiInput(),
        CORPUS_INDEX_Q09_SEARCH_ENDPOINT:
          "http://corpus-index-v09-search.internal.local:7280",
        LEGAL_SEARCH_PROVIDER: "corpus-index",
        PUBLIC_LAW_DATABASE_POOL_MAX: "4",
        PUBLIC_LAW_DATABASE_URL: url,
      },
      mode: "development",
    });

    expect(result.status).toBe("valid");
    if (result.status === "valid") {
      expect(result.values["PUBLIC_LAW_DATABASE_POOL_MAX"]).toBe(4);
      expect(result.values["PUBLIC_LAW_DATABASE_URL"]).toBe(url);
    }
  });

  test.each([
    {
      expected:
        "MICROSOFT_AUTH_TENANT_ID is required when Microsoft OAuth is configured.",
      overrides: { MICROSOFT_AUTH_CLIENT_ID: "client-id" },
    },
    {
      expected:
        "LEGAL_SEARCH_PROVIDER=corpus-index requires CORPUS_INDEX_Q09_SEARCH_ENDPOINT or CORPUS_INDEX_Q09_ENDPOINT.",
      overrides: { LEGAL_SEARCH_PROVIDER: "corpus-index" },
    },
    {
      expected: "CONTENT_ENCRYPTION_KEY is required outside local development.",
      overrides: { NODE_ENV: "production" },
    },
    {
      expected: "USE_MOCK_AI is only supported in local development and tests.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
        USE_MOCK_AI: "true",
      },
    },
    {
      expected: 'S3_CREDENTIALS_PROVIDER="env" requires static S3 credentials.',
      overrides: {
        S3_ACCESS_KEY_ID: "",
        S3_CREDENTIALS_PROVIDER: "env",
        S3_SECRET_ACCESS_KEY: "",
      },
    },
    {
      expected: 'S3_CREDENTIALS_PROVIDER="env" requires static S3 credentials.',
      overrides: {
        S3_ACCESS_KEY_ID: " use-iam-role ",
        S3_CREDENTIALS_PROVIDER: "env",
        S3_SECRET_ACCESS_KEY: "USE-IAM-ROLE",
      },
    },
    {
      expected: 'S3_CREDENTIALS_PROVIDER="env" requires static S3 credentials.',
      overrides: {
        S3_ACCESS_KEY_ID: "PLACEHOLDER_SET_ME",
        S3_CREDENTIALS_PROVIDER: "env",
        S3_SECRET_ACCESS_KEY: "UNCONFIGURED",
      },
    },
    {
      expected:
        "DATABASE_URL must enable TLS outside loopback or Railway private networking.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        DATABASE_URL:
          "postgres://owner:password@db.example.com:5432/stella?sslmode=disable",
        NODE_ENV: "production",
      },
    },
    {
      expected:
        "PUBLIC_LAW_DATABASE_URL must enable TLS outside loopback or Railway private networking.",
      overrides: {
        PUBLIC_LAW_DATABASE_URL:
          "postgres://case_law_reader:password@db.example.com:5432/stella?sslmode=disable",
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "staging",
      },
    },
    {
      expected:
        "Public-law database URLs are only supported in local development.",
      overrides: {
        PUBLIC_LAW_DATABASE_URL:
          "postgres://case_law_reader:password@db.example.com:5432/stella?sslmode=require",
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "staging",
      },
    },
    {
      expected:
        "CORPUS_INDEX_Q09_ENDPOINT must use HTTPS unless it targets loopback or the private corpus-index-v09 Cloud Map service.",
      overrides: {
        CORPUS_INDEX_Q09_ENDPOINT: "http://quickwit-admin.example.com",
      },
    },
    {
      expected:
        "CORPUS_INDEX_Q09_SEARCH_ENDPOINT must use HTTPS unless it targets a loopback address or the private corpus-index-v09 Cloud Map service.",
      overrides: {
        CORPUS_INDEX_Q09_SEARCH_ENDPOINT: "http://quickwit-search.example.com",
      },
    },
    {
      expected:
        "CORPUS_INDEX_Q09_SEARCH_ENDPOINT is only supported in local development or against the private corpus-index-v09 Cloud Map service.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        CORPUS_INDEX_Q09_SEARCH_ENDPOINT: "https://quickwit-search.example.com",
        NODE_ENV: "staging",
      },
    },
    {
      expected:
        'Public-law database URLs require LEGAL_SEARCH_PROVIDER="corpus-index".',
      overrides: {
        PUBLIC_LAW_DATABASE_URL:
          "postgres://case_law_reader:password@db.example.com:5432/stella?sslmode=require",
      },
    },
    {
      expected:
        "Public-law database URLs require CORPUS_INDEX_Q09_SEARCH_ENDPOINT.",
      overrides: {
        PUBLIC_LAW_DATABASE_URL:
          "postgres://case_law_reader:password@db.example.com:5432/stella?sslmode=require",
        LEGAL_SEARCH_PROVIDER: "corpus-index",
      },
    },
    {
      expected:
        "CORPUS_INDEX_Q09_ENDPOINT must be unset when a public-law database URL is configured.",
      overrides: {
        PUBLIC_LAW_DATABASE_URL:
          "postgres://case_law_reader:password@db.example.com:5432/stella?sslmode=require",
        CORPUS_INDEX_Q09_ENDPOINT:
          "http://corpus-index-v09.internal.local:7280",
        CORPUS_INDEX_Q09_SEARCH_ENDPOINT:
          "http://corpus-index-v09-search.internal.local:7280",
        LEGAL_SEARCH_PROVIDER: "corpus-index",
      },
    },
    {
      expected:
        "S3_ENDPOINT must use HTTPS unless it targets a loopback address.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
        S3_ENDPOINT: "http://storage.example.com",
      },
    },
    {
      expected:
        "REDIS_URL must use rediss:// unless it targets loopback or Railway private networking.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
        REDIS_URL: "redis://cache.example.com:6379",
      },
    },
    {
      expected:
        "BETTER_AUTH_URL must use HTTPS unless it targets a loopback address.",
      overrides: {
        BETTER_AUTH_URL: "http://api.example.com",
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
      },
    },
    {
      expected:
        "FRONTEND_URL must use HTTPS unless it targets a loopback address.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        FRONTEND_URL: "http://workspace.example.com",
        NODE_ENV: "production",
      },
    },
    {
      expected:
        "PUBLIC_URL must use HTTPS unless it targets a loopback address.",
      overrides: {
        CONTENT_ENCRYPTION_KEY: "a".repeat(64),
        NODE_ENV: "production",
        PUBLIC_URL: "http://public-api.example.com",
      },
    },
  ])("applies runtime invariant: $expected", ({ expected, overrides }) => {
    const result = validateDoctorEnvironment({
      app: "api",
      input: { ...validApiInput(), ...overrides },
      // A case that names no NODE_ENV checks the local launcher configuration.
      mode: "NODE_ENV" in overrides ? undefined : "development",
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(expected);
    }
  });

  // Every mode is configurable: `on` became one once corpus cursors started
  // naming the dictionary they were built against, and a guard left behind
  // would keep the mode unreachable for no remaining reason. Driven by the
  // canonical list, so a mode added later cannot skip the doctor invariant.
  test.each(QUERY_EXPANSION_MODES)(
    "QUERY_EXPANSION_MODE=%p passes the runtime invariants",
    (mode) => {
      expect(
        validateDoctorEnvironment({
          app: "api",
          input: { ...validApiInput(), QUERY_EXPANSION_MODE: mode },
          mode: "development",
        }).status,
      ).toBe("valid");
    },
  );

  test("applies the selected API mode to runtime invariants", () => {
    const result = validateDoctorEnvironment({
      app: "api",
      input: validApiInput(),
      mode: "production",
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(
        "CONTENT_ENCRYPTION_KEY is required outside local development.",
      );
    }
  });

  test("checks a configuration without the local development opt-in as strict", () => {
    const result = validateDoctorEnvironment({
      app: "api",
      input: validApiInput(),
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(
        "CONTENT_ENCRYPTION_KEY is required outside local development.",
      );
    }
  });

  test("reports the local development opt-in outside a local NODE_ENV", () => {
    const result = validateDoctorEnvironment({
      app: "api",
      input: {
        ...validApiInput(),
        NODE_ENV: "production",
        STELLA_LOCAL_DEV: "1",
      },
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toEqual([
        "STELLA_LOCAL_DEV=1 requires NODE_ENV=development or test; NODE_ENV is production.",
      ]);
    }
  });

  test("applies the web runtime invariant", () => {
    const result = validateDoctorEnvironment({
      app: "web",
      input: {
        ...parseEnvText(renderWebEnvExample()),
        VITE_PUBLIC_LAW_ENABLED: "false",
        VITE_PUBLIC_LAW_INDEXING_ENABLED: "true",
      },
    });
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues).toContain(
        "VITE_PUBLIC_LAW_INDEXING_ENABLED requires VITE_PUBLIC_LAW_ENABLED.",
      );
    }
  });
});

describe("environment usage auditing", () => {
  test("audits source files but excludes workspace build output", () => {
    for (const parent of ["apps", "packages"]) {
      for (const extension of ["js", "mjs", "ts"]) {
        expect(
          isIgnoredAuditPath(
            `${parent}/example/dist/assets/vendor.${extension}`,
          ),
        ).toBe(true);
        expect(
          isIgnoredAuditPath(`${parent}/example/src/dist/reader.${extension}`),
        ).toBe(false);
      }
    }
  });

  test("finds static runtime, Vite, and deployment references", () => {
    const usages = findEnvUsages(
      ".github/workflows/example.yml",
      [
        'process.env["API_TOKEN"]',
        "Bun.env.RUNTIME_MODE",
        "import.meta.env.VITE_API_URL",
        'import.meta.env["VITE_PUBLIC_APP_URL"]',
        `${String.fromCodePoint(36)}{{ secrets.DEPLOY_KEY }}`,
        `image: ${String.fromCodePoint(36)}{STELLA_API_IMAGE:-stella:latest}`,
      ].join("\n"),
    );

    expect(usages.map(({ name }) => name).toSorted()).toEqual([
      "API_TOKEN",
      "RUNTIME_MODE",
      "STELLA_API_IMAGE",
      "VITE_API_URL",
      "VITE_PUBLIC_APP_URL",
    ]);
  });

  test("leaves workflow-scoped secrets outside the app runtime contract", () => {
    expect(
      findEnvUsages(
        ".github/workflows/example.yml",
        `${String.fromCodePoint(36)}{{ secrets.DEPLOY_KEY }}`,
      ),
    ).toEqual([]);
  });

  test("finds bare Docker build variables", () => {
    expect(
      findEnvUsages(
        "apps/web/Dockerfile",
        "FROM --platform=$BUILDPLATFORM image",
      ),
    ).toEqual([
      { file: "apps/web/Dockerfile", line: 1, name: "BUILDPLATFORM" },
    ]);
  });

  test("finds required shell environment inputs", () => {
    expect(
      findEnvUsages(
        "scripts/example.sh",
        `release_ref="${String.fromCodePoint(36)}{RELEASE_REF:?RELEASE_REF is required}"`,
      ),
    ).toEqual([{ file: "scripts/example.sh", line: 1, name: "RELEASE_REF" }]);
  });

  test("ignores dependency and cache paths at any depth", () => {
    expect(isIgnoredAuditPath("node_modules/package/Dockerfile")).toBe(true);
    expect(isIgnoredAuditPath("apps/web/node_modules/package/Dockerfile")).toBe(
      true,
    );
    expect(isIgnoredAuditPath(".cache/generated/Dockerfile")).toBe(true);
    expect(isIgnoredAuditPath("apps/api/Dockerfile")).toBe(false);
  });

  test("traces literal names through computed environment helpers", () => {
    const usages = findEnvUsages(
      "scripts/example.ts",
      [
        'const DEPLOYMENT_URL_ENV = "API_DEPLOYMENT_URL";',
        "const readEnv = (name: string) => process.env[name];",
        'readEnv("API_DEPLOYMENT_EXPECTED_COMMIT");',
        "readEnv(DEPLOYMENT_URL_ENV);",
        "readEnv(dynamicName);",
      ].join("\n"),
    );

    expect(usages).toEqual([
      {
        file: "scripts/example.ts",
        line: 3,
        name: "API_DEPLOYMENT_EXPECTED_COMMIT",
      },
      { file: "scripts/example.ts", line: 4, name: "API_DEPLOYMENT_URL" },
    ]);
  });

  test("traces object properties through destructured environment helpers", () => {
    const usages = findEnvUsages(
      "apps/legal-atlas-runner/src/env.ts",
      [
        "const readIntegerEnv = ({ name: envName }: IntegerEnvOptions) =>",
        "  Bun.env[envName];",
        "readIntegerEnv({",
        '  name: "MAX_CONCURRENT_DB_WRITES",',
        "});",
      ].join("\n"),
    );

    expect(usages).toEqual([
      {
        file: "apps/legal-atlas-runner/src/env.ts",
        line: 4,
        name: "MAX_CONCURRENT_DB_WRITES",
      },
    ]);
  });

  test("finds static Rust runtime and build-time environment reads", () => {
    expect(
      findEnvUsages(
        "apps/desktop/src-tauri/src/config.rs",
        [
          'option_env!("STELLA_DESKTOP_DEFAULT_ORIGINS");',
          'env!("STELLA_DESKTOP_BUILD_ID");',
          'std::env::var("STELLA_DESKTOP_ALLOWED_ORIGINS");',
          'std::env::var_os("STELLA_DESKTOP_BRIDGE_PORT");',
        ].join("\n"),
      ),
    ).toEqual([
      {
        file: "apps/desktop/src-tauri/src/config.rs",
        line: 3,
        name: "STELLA_DESKTOP_ALLOWED_ORIGINS",
      },
      {
        file: "apps/desktop/src-tauri/src/config.rs",
        line: 4,
        name: "STELLA_DESKTOP_BRIDGE_PORT",
      },
      {
        file: "apps/desktop/src-tauri/src/config.rs",
        line: 1,
        name: "STELLA_DESKTOP_DEFAULT_ORIGINS",
      },
      {
        file: "apps/desktop/src-tauri/src/config.rs",
        line: 2,
        name: "STELLA_DESKTOP_BUILD_ID",
      },
    ]);
  });
});

describe("web container build arguments", () => {
  const DOLLAR = String.fromCodePoint(36);
  const reference = (name: string) => `${DOLLAR}{${name}}`;

  type BuilderStageOptions = {
    declarations: string[];
    exports: [name: string, value: string][];
  };

  const builderStage = ({ declarations, exports }: BuilderStageOptions) =>
    [
      "FROM oven/bun AS deps",
      "ARG DEPS_STAGE_ONLY",
      "FROM deps AS builder",
      ...declarations.map((declaration) => `ARG ${declaration}`),
      "ENV NODE_ENV=production",
      "RUN \\",
      ...exports.map(([name, value]) => `    ${name}="${value}" \\`),
      "    bun --filter @stll/web build",
    ].join("\n");

  test("cover every client key in the committed web Dockerfile", async () => {
    const dockerfile = await Bun.file(
      new URL("../apps/web/Dockerfile", import.meta.url),
    ).text();

    expect(
      findWebBuildArgGaps({
        clientKeys: Object.keys(WEB_ENV_SCHEMA),
        dockerfile,
      }),
    ).toEqual([]);
  });

  test("derive the deployment contract from schema exports", () => {
    const contract = JSON.parse(
      renderWebBuildContract({
        clientKeys: ["VITE_SECOND", "VITE_FIRST"],
        dockerfile: builderStage({
          declarations: ["FIRST_INPUT", "VITE_SECOND"],
          exports: [
            ["VITE_FIRST", reference("FIRST_INPUT")],
            ["VITE_SECOND", reference("VITE_SECOND")],
          ],
        }),
      }),
    );

    expect(contract).toEqual({
      version: 1,
      variables: {
        VITE_FIRST: "FIRST_INPUT",
        VITE_SECOND: "VITE_SECOND",
      },
    });
  });

  test("reject an indirect deployment mapping", () => {
    expect(() =>
      renderWebBuildContract({
        clientKeys: ["VITE_EXAMPLE"],
        dockerfile: builderStage({
          declarations: ["EXAMPLE_INPUT"],
          exports: [["VITE_EXAMPLE", `prefix-${reference("EXAMPLE_INPUT")}`]],
        }),
      }),
    ).toThrow("VITE_EXAMPLE must map directly to one build argument");
  });

  test("report a schema key the build command never exports", () => {
    const gaps = findWebBuildArgGaps({
      clientKeys: ["VITE_API_URL", "VITE_FEATURE_INBOX"],
      dockerfile: builderStage({
        declarations: ["PUBLIC_API_URL"],
        exports: [["VITE_API_URL", reference("PUBLIC_API_URL")]],
      }),
    });

    expect(gaps).toEqual([{ name: "VITE_FEATURE_INBOX", type: "missing" }]);
    expect(gaps.map(formatWebBuildArgGap).join("\n")).toContain(
      "VITE_FEATURE_INBOX",
    );
  });

  test("report an export whose build argument is never declared", () => {
    expect(
      findWebBuildArgGaps({
        clientKeys: ["VITE_API_URL"],
        dockerfile: builderStage({
          declarations: [],
          exports: [["VITE_API_URL", reference("PUBLIC_API_URL")]],
        }),
      }),
    ).toEqual([
      { name: "VITE_API_URL", reference: "PUBLIC_API_URL", type: "undeclared" },
    ]);
  });

  test("scope declared build arguments to the builder stage", () => {
    expect(
      findWebBuildArgGaps({
        clientKeys: ["VITE_API_URL"],
        dockerfile: builderStage({
          declarations: [],
          exports: [["VITE_API_URL", reference("DEPS_STAGE_ONLY")]],
        }),
      }),
    ).toEqual([
      {
        name: "VITE_API_URL",
        reference: "DEPS_STAGE_ONLY",
        type: "undeclared",
      },
    ]);
  });

  test("accept a declaration that carries a default", () => {
    expect(
      findWebBuildArgGaps({
        clientKeys: ["VITE_SELFHOST"],
        dockerfile: builderStage({
          declarations: ["VITE_SELFHOST=true"],
          exports: [["VITE_SELFHOST", reference("VITE_SELFHOST")]],
        }),
      }),
    ).toEqual([]);
  });

  test("reject an export backed only by ENV", () => {
    expect(
      findWebBuildArgGaps({
        clientKeys: ["VITE_FEATURE_INBOX"],
        dockerfile: [
          "FROM oven/bun AS builder",
          "ENV VITE_FEATURE_INBOX=false",
          "RUN \\",
          `    VITE_FEATURE_INBOX="${reference("VITE_FEATURE_INBOX")}" \\`,
          "    bun --filter @stll/web build",
        ].join("\n"),
      }),
    ).toEqual([
      {
        name: "VITE_FEATURE_INBOX",
        reference: "VITE_FEATURE_INBOX",
        type: "undeclared",
      },
    ]);
  });

  test("report an export the client schema does not declare", () => {
    expect(
      findWebBuildArgGaps({
        clientKeys: [],
        dockerfile: builderStage({
          declarations: ["VITE_RETIRED_FLAG"],
          exports: [["VITE_RETIRED_FLAG", reference("VITE_RETIRED_FLAG")]],
        }),
      }),
    ).toEqual([{ name: "VITE_RETIRED_FLAG", type: "unknown" }]);
  });

  test("fail loudly when the build command moves", () => {
    expect(() =>
      parseWebBuildContract("FROM oven/bun AS builder\nRUN bun run build\n"),
    ).toThrow("no longer runs");
  });
});

for (const name of [
  "__proto__",
  "constructor",
  "toString",
  "hasOwnProperty",
  "ENV_VALUE",
  "1",
]) {
  test(`environment normalization retains the own variable ${name}`, () => {
    for (const value of ["configured", "", undefined]) {
      const result = normalizeEmptyEnvironment({ [name]: value });
      expect(Object.hasOwn(result, name)).toBe(true);
      expect(result[name]).toBe(value === "" ? undefined : value);
    }
  });
}

for (const name of ["__proto__", "constructor", "ENV_VALUE"]) {
  test(`ambient variable ${name} reaches Bun dotenv expansion`, () => {
    expect(
      parseEnvText(`FORWARDED=$${name}`, { [name]: "configured" }),
    ).toEqual({
      FORWARDED: "configured",
    });
  });
}

describe("catalog keys without a reader", () => {
  const names = new Set(["PLANTED_UNREAD_KEY", "READ_KEY", "SDK_READ_KEY"]);
  const envModules = new Set(["apps/api/src/env.ts", "apps/web/src/env.ts"]);
  const sources = new Map([
    [
      "apps/api/src/lib/keys.ts",
      'export const READ_KEY_NAME = "READ_KEY";\nexport const OTHER = "SDK_READ_KEY" as const;\nexport const HIDDEN = "READ_KEY";',
    ],
  ]);
  const context = {
    envModules,
    rustEnvHelpers: new Map([
      ["apps/desktop/src-tauri/src/", new Set(["crate::store::memory_only"])],
    ]),
    sources,
  };
  const readsIn = (file: string, text: string) => [
    ...findEnvNameReads({ context, file, names, text }),
  ];

  test.each([
    ["a process.env member", "process.env.READ_KEY;"],
    ["a computed process.env member", 'process.env["READ_KEY"];'],
    ["a Bun.env member", "Bun.env.READ_KEY;"],
    ["an import.meta.env member", "import.meta.env.READ_KEY;"],
    ["destructuring from process.env", "const { READ_KEY } = process.env;"],
    [
      "a helper reading process.env by its argument",
      [
        "const readEnv = (name: string) => process.env[name];",
        'readEnv("READ_KEY");',
      ].join("\n"),
    ],
    [
      "a member of an imported createEnv export",
      'import { env } from "@/api/env";\nenv.READ_KEY;',
    ],
    [
      "a computed member of an imported createEnv export",
      'import { env as config } from "../env";\nconfig["READ_KEY"];',
    ],
    [
      "a member of a dynamically imported createEnv export",
      'const { env } = await import("@/api/env");\nenv.READ_KEY;',
    ],
    [
      "destructuring from an imported createEnv export",
      'import { env } from "@/api/env";\nconst { READ_KEY: value } = env;',
    ],
    [
      "a process.env member keyed by a constant in the file",
      'const NAME = "READ_KEY";\nprocess.env[NAME];',
    ],
    [
      "a process.env member keyed by an imported constant",
      'import { READ_KEY_NAME } from "./keys";\nprocess.env[READ_KEY_NAME];',
    ],
    [
      "a createEnv export member keyed by an aliased constant import",
      'import { env } from "@/api/env";\nimport { READ_KEY_NAME as name } from "@/api/lib/keys";\nenv[name];',
    ],
    [
      "an aliased import keyed by an aliased constant, never spelling the key",
      'import { env as config } from "@/api/env";\nimport { HIDDEN as key } from "./keys";\nconfig[key];',
    ],
    [
      "a destructured computed key",
      'const NAME = "READ_KEY";\nconst { [NAME]: value } = process.env;',
    ],
    [
      "a module constant that an unrelated block redeclares",
      'const NAME = "READ_KEY";\n{ const NAME = "OTHER"; }\nprocess.env[NAME];',
    ],
    [
      "a key read before an assignment",
      "process.env.OTHER = process.env.READ_KEY;",
    ],
    [
      "a helper reading Bun.env by an object parameter",
      'const read = ({ name }: Options) => Bun.env[name];\nread({ name: "READ_KEY" });',
    ],
  ])("counts %s", (_label, text) => {
    expect(readsIn("apps/api/src/lib/example.ts", text)).toEqual(["READ_KEY"]);
  });

  test("counts a read of its own createEnv result in a module that never spells env", () => {
    const file = "apps/api/src/settings.ts";
    const text =
      'import { HIDDEN as key } from "@/api/lib/keys";\nconst cfg = createServerEnv({});\ncfg[key];';
    expect(text).not.toContain("env");
    expect([
      ...findEnvNameReads({
        context: { ...context, envModules: new Set([file]) },
        file,
        names,
        text,
      }),
    ]).toEqual(["READ_KEY"]);
  });

  test.each([
    [
      "a createEnv module",
      "apps/api/src/settings.ts",
      "apps/api/src/lib/example.ts",
      "@/api/settings",
    ],
    [
      "a createEnv index module",
      "apps/api/src/config/index.ts",
      "apps/api/src/lib/example.ts",
      "../config",
    ],
    [
      "a createEnv module through an escaped specifier",
      "apps/api/src/settings.ts",
      "apps/api/src/lib/example.ts",
      "@/api/sett\\u0069ngs",
    ],
    [
      "a createEnv module through a continued specifier",
      "apps/api/src/settings.ts",
      "apps/api/src/lib/example.ts",
      "@/api/set\\\ntings",
    ],
    [
      "a createEnv index module by its file name",
      "apps/api/src/index.ts",
      "apps/web/src/lib/example.ts",
      "@/api/index",
    ],
    [
      "a createEnv module from its same-named directory",
      "apps/api/src/zone.ts",
      "apps/api/src/zone/example.ts",
      ".",
    ],
    [
      "a createEnv module from its .js-named directory",
      "apps/api/src/zone.ts",
      "apps/api/src/zone.js/example.ts",
      ".",
    ],
    [
      "a createEnv module named by its suffix alone",
      "apps/api/src/.ts",
      "apps/web/src/lib/example.ts",
      "@/api/",
    ],
    [
      "a createEnv index module from its directory",
      "apps/api/src/lib/index.ts",
      "apps/api/src/lib/example.ts",
      ".",
    ],
    [
      "a createEnv index module from below its directory",
      "apps/api/src/index.ts",
      "apps/api/src/lib/example.ts",
      "..",
    ],
  ])(
    "counts a read of %s through names that never spell env or the key",
    (_label, module, file, specifier) => {
      const text = `import { values as cfg } from "${specifier}";\nimport { HIDDEN as key } from "@/api/lib/keys";\ncfg[key];`;
      expect(text).not.toContain("env");
      expect([
        ...findEnvNameReads({
          context: { ...context, envModules: new Set([module]) },
          file,
          names,
          text,
        }),
      ]).toEqual(["READ_KEY"]);
    },
  );

  test.each([
    ["a comment", "// process.env.READ_KEY configures this."],
    ["a schema key", "const schema = { READ_KEY: v.string() };"],
    ["a type member", "type Config = { READ_KEY?: string };"],
    ["a string naming the key", 'limit("READ_KEY");'],
    ["a string held as a value", 'const caps = { active: "READ_KEY" };'],
    ["a member of a parameter", "const read = (env: Env) => env.READ_KEY;"],
    [
      "a member of a schema object",
      'import { envBaseServerSchema } from "./env-base-schema";\nenvBaseServerSchema.READ_KEY;',
    ],
    [
      "a member of a non-createEnv import",
      'import { env } from "@/api/tests/env";\nenv.READ_KEY;',
    ],
    [
      "a process.env member keyed by a parameter",
      "const read = (name: string) => process.env[name];",
    ],
    ["an assignment", 'process.env.READ_KEY = "1";'],
    [
      "a helper writing process.env by its argument",
      'const write = (name: string) => {\n  process.env[name] = "1";\n};\nwrite("READ_KEY");',
    ],
    [
      "a helper call with a constant a parameter shadows",
      'const NAME = "READ_KEY";\nconst read = (name: string) => process.env[name];\nconst run = (NAME: string) => read(NAME);',
    ],
    ["a computed assignment", 'process.env["READ_KEY"] ??= "1";'],
    [
      "a compound assignment to a createEnv export",
      'import { env } from "@/api/env";\nenv.READ_KEY += "x";',
    ],
    ["an update", "process.env.READ_KEY++;"],
    ["a delete", "delete process.env.READ_KEY;"],
    [
      "a destructuring assignment target",
      "({ value: process.env.READ_KEY } = source);",
    ],
    [
      "a constant a parameter shadows",
      'const NAME = "READ_KEY";\nconst read = (NAME: string) => process.env[NAME];',
    ],
    [
      "an imported constant a let shadows",
      'import { READ_KEY_NAME } from "./keys";\nfunction read() {\n  let READ_KEY_NAME = other();\n  return process.env[READ_KEY_NAME];\n}',
    ],
    [
      "a constant a catch binding shadows",
      'const NAME = "READ_KEY";\ntry { run(); } catch (NAME) { process.env[NAME]; }',
    ],
    [
      "a constant a nested var shadows",
      'const NAME = "READ_KEY";\nfunction read() {\n  if (ready) { var NAME = other(); }\n  return process.env[NAME];\n}',
    ],
    [
      "a constant an inner const shadows",
      'const NAME = "READ_KEY";\nfunction read() {\n  const NAME = other();\n  return process.env[NAME];\n}',
    ],
  ])("ignores %s", (_label, text) => {
    expect(readsIn("apps/api/src/lib/example.ts", text)).toEqual([]);
  });

  test("ignores the arguments of createEnv and the schema modules", () => {
    expect(
      readsIn(
        "apps/web/src/env.ts",
        "export const env = createClientEnv({ runtimeEnv: { READ_KEY: import.meta.env.READ_KEY } });",
      ),
    ).toEqual([]);
    expect(
      readsIn(
        "apps/web/src/env.ts",
        'export const env = createClientEnv({ runtimeEnv: { READ_KEY: process.env["READ_KEY"] } });',
      ),
    ).toEqual([]);
    expect(
      readsIn(
        "apps/api/src/env-schema.ts",
        "export const resolve = () => process.env.READ_KEY;",
      ),
    ).toEqual([]);
  });

  test.each([
    [
      "a member of the module's createEnv result",
      "export const envBase = createServerEnv({ runtimeEnv: process.env });\nexport const mode = () => envBase.READ_KEY;",
    ],
    [
      "a process.env member outside the createEnv call",
      "export const env = createServerEnv({ runtimeEnv: process.env });\nconst raw = process.env.READ_KEY;",
    ],
    [
      "a member of a copy spreading the createEnv result",
      "const envApi = createServerEnv({ runtimeEnv: process.env });\nconst validated = { ...envApi, OTHER: 1 };\nvalidated.READ_KEY;",
    ],
  ])("counts in a createEnv module %s", (_label, text) => {
    expect(readsIn("apps/api/src/env.ts", text)).toEqual(["READ_KEY"]);
  });

  test.each([
    ["declares itself", 'READ_KEY: "x"'],
    ["takes from an inline object spread", '...{ READ_KEY: "x" }'],
    ["takes from another spread", "...overrides"],
  ])("ignores a key a copy of the createEnv result %s", (_label, entry) => {
    expect(
      readsIn(
        "apps/api/src/env.ts",
        `const envApi = createServerEnv({ runtimeEnv: process.env });\nconst validated = { ...envApi, ${entry} };\nvalidated.READ_KEY;`,
      ),
    ).toEqual([]);
  });

  test.each([
    ["env::var", 'let value = env::var("READ_KEY");'],
    ["env::var_os", 'let value = env::var_os( "READ_KEY" );'],
    ["std::env::var", 'let value = std::env::var("READ_KEY");'],
    ["env!", 'const VALUE: &str = env!("READ_KEY");'],
    ["option_env!", 'const VALUE: Option<&str> = option_env!("READ_KEY");'],
    [
      "env::var_os of a constant",
      'const NAME: &str =\n  "READ_KEY";\nfn read() { std::env::var_os(NAME); }',
    ],
    [
      "a helper call with a constant",
      'const NAME: &str = "READ_KEY";\nfn read() { crate::store::memory_only(NAME); }',
    ],
    [
      "a helper its module imports",
      'use crate::store::{self, Other};\nfn read() { store::memory_only("READ_KEY"); }',
    ],
  ])("counts the Rust lookup %s", (_label, text) => {
    expect(readsIn("apps/desktop/src-tauri/src/config.rs", text)).toEqual([
      "READ_KEY",
    ]);
  });

  test.each([
    ["a comment", '// env::var("READ_KEY") was read here once.'],
    ["a constant", 'const DEBUG_ENV: &str = "READ_KEY";'],
    [
      "a constant passed to a function that is no helper",
      'const NAME: &str = "READ_KEY";\nfn read() { describe(NAME); }',
    ],
    [
      "a test module",
      '#[cfg(test)]\nmod tests {\n  fn read() { std::env::var("READ_KEY"); }\n}',
    ],
    [
      "a test function",
      '#[test]\nfn reads() { let _ = std::env::var("READ_KEY"); }',
    ],
    [
      "a call to a same-named function on an unrelated path",
      'fn read() { other::memory_only("READ_KEY"); }',
    ],
    [
      "a constant a let shadows",
      'const NAME: &str = "READ_KEY";\nfn read() {\n  let NAME = other();\n  std::env::var(NAME);\n}',
    ],
    [
      "a constant a parameter shadows",
      'const NAME: &str = "READ_KEY";\nfn read(NAME: &str) { std::env::var(NAME); }',
    ],
  ])("ignores Rust %s", (_label, text) => {
    expect(readsIn("apps/desktop/src-tauri/src/config.rs", text)).toEqual([]);
  });

  test("counts deployment references", () => {
    expect(
      readsIn(
        "apps/api/Dockerfile",
        `RUN test -n "${String.fromCodePoint(36)}{READ_KEY}"`,
      ),
    ).toEqual(["READ_KEY"]);
  });

  const npmReader = {
    type: "npm",
    package: "example-sdk",
    version: "1.2.3",
    file: "dist/env.js",
  } as const;
  const crateReader = {
    type: "crate",
    crate: "example-dirs",
    version: "7.0.0",
    lockfile: "apps/desktop/src-tauri/Cargo.lock",
    file: "src/lin.rs",
  } as const;

  type Fixture = { root: string };

  const withInstalledDependencies = (run: (fixture: Fixture) => void) => {
    const root = mkdtempSync(path.join(tmpdir(), "env-readers-"));
    try {
      const packageRoot = path.join(root, "node_modules", "example-sdk");
      mkdirSync(path.join(packageRoot, "dist"), { recursive: true });
      writeFileSync(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ name: "example-sdk", version: "1.2.3" }),
      );
      writeFileSync(
        path.join(packageRoot, "dist", "env.js"),
        [
          "// SDK_READ_KEY overrides the token.",
          'export const token = () => process.env["SDK_READ_KEY"];',
          'export const label = "PLANTED_UNREAD_KEY";',
        ].join("\n"),
      );
      writeFileSync(
        path.join(root, "bun.lock"),
        '{ "packages": { "example-sdk": ["example-sdk@1.2.3"] } }\n',
      );
      mkdirSync(path.join(root, "apps", "desktop", "src-tauri"), {
        recursive: true,
      });
      writeFileSync(
        path.join(root, crateReader.lockfile),
        [
          "[[package]]",
          'name = "example-dirs"',
          'version = "7.0.0"',
          'source = "registry+https://github.com/rust-lang/crates.io-index"',
          "",
        ].join("\n"),
      );
      run({ root });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  };

  const failuresFor = (
    { root }: Fixture,
    dependencyReaders: Parameters<
      typeof unreadEnvKeyFailures
    >[0]["dependencyReaders"],
    reads = new Set(["PLANTED_UNREAD_KEY", "READ_KEY"]),
  ) =>
    unreadEnvKeyFailures({
      dependencyReaders,
      names,
      reads,
      root,
    });

  test("fails on a planted key nothing reads, naming both fixes", () => {
    withInstalledDependencies((fixture) => {
      expect(
        failuresFor(
          fixture,
          { SDK_READ_KEY: npmReader },
          new Set(["READ_KEY"]),
        ),
      ).toEqual([
        "PLANTED_UNREAD_KEY: nothing reads it. Remove it from its schema and scripts/env-catalog.ts; when stella reads it through a separate parser or a name held as a value, cite that reader in SOURCE_ENV_READERS (scripts/env-source-readers.ts); when an installed dependency reads it by name, cite that package or crate, its version and file in DEPENDENCY_ENV_READERS (scripts/env-dependency-readers.ts).",
      ]);
    });
  });

  test("verifies a crate citation by its Cargo.lock pin alone", () => {
    withInstalledDependencies((fixture) => {
      expect(
        failuresFor(fixture, {
          SDK_READ_KEY: { ...crateReader, file: "src/not-unpacked-here.rs" },
        }),
      ).toEqual([]);
    });
  });

  test.each([
    ["an npm package", npmReader],
    ["a Cargo crate", crateReader],
  ])("accepts a dependency reader in %s", (_label, reader) => {
    withInstalledDependencies((fixture) => {
      expect(failuresFor(fixture, { SDK_READ_KEY: reader })).toEqual([]);
    });
  });

  test.each([
    [
      "a version the checkout does not install",
      { ...npmReader, version: "1.2.4" },
      "SDK_READ_KEY: DEPENDENCY_ENV_READERS cites example-sdk@1.2.4, but this checkout installs example-sdk@1.2.3.",
    ],
    [
      "a missing file",
      { ...npmReader, file: "dist/missing.js" },
      "SDK_READ_KEY: example-sdk@1.2.3 has no dist/missing.js.",
    ],
    [
      "a path outside the package",
      { ...npmReader, file: "../../bun.lock" },
      "SDK_READ_KEY: example-sdk@1.2.3 ../../bun.lock resolves outside the package.",
    ],
    [
      "a package the checkout does not install",
      { ...npmReader, package: "absent-sdk" },
      "SDK_READ_KEY: DEPENDENCY_ENV_READERS cites absent-sdk, which this checkout does not install.",
    ],
    [
      "a crate version the lockfile does not lock",
      { ...crateReader, version: "7.0.1" },
      "SDK_READ_KEY: DEPENDENCY_ENV_READERS cites example-dirs@7.0.1, which apps/desktop/src-tauri/Cargo.lock does not lock from crates.io.",
    ],
  ])("rejects a dependency reader citing %s", (_label, reader, failure) => {
    withInstalledDependencies((fixture) => {
      expect(failuresFor(fixture, { SDK_READ_KEY: reader })).toEqual([failure]);
    });
  });

  test("rejects a cited file that holds the name without looking it up", () => {
    withInstalledDependencies((fixture) => {
      expect(
        failuresFor(
          fixture,
          { PLANTED_UNREAD_KEY: npmReader, SDK_READ_KEY: npmReader },
          new Set(["READ_KEY"]),
        ),
      ).toEqual([
        "PLANTED_UNREAD_KEY: example-sdk@1.2.3 dist/env.js does not look it up.",
      ]);
    });
  });

  test("rejects a cited file whose symlink leaves the package", () => {
    withInstalledDependencies((fixture) => {
      const outside = path.join(fixture.root, "outside.js");
      writeFileSync(outside, 'process.env["SDK_READ_KEY"];\n');
      symlinkSync(
        outside,
        path.join(
          fixture.root,
          "node_modules",
          "example-sdk",
          "dist",
          "link.js",
        ),
      );

      expect(
        failuresFor(fixture, {
          SDK_READ_KEY: { ...npmReader, file: "dist/link.js" },
        }),
      ).toEqual([
        "SDK_READ_KEY: example-sdk@1.2.3 dist/link.js resolves outside the package.",
      ]);
    });
  });

  test("rejects a dependency reader for a key the catalog lacks or reads itself", () => {
    withInstalledDependencies((fixture) => {
      expect(
        failuresFor(
          fixture,
          { READ_KEY: npmReader, RETIRED_KEY: npmReader },
          new Set(["PLANTED_UNREAD_KEY", "READ_KEY", "SDK_READ_KEY"]),
        ),
      ).toEqual([
        "READ_KEY: stella reads it by name; drop its DEPENDENCY_ENV_READERS entry.",
        "RETIRED_KEY: DEPENDENCY_ENV_READERS cites a key no schema declares; drop the entry.",
      ]);
    });
  });
});

test("the changed files alone are held to the catalog", () => {
  const root = mkdtempSync(path.join(tmpdir(), "env-usages-"));
  try {
    mkdirSync(path.join(root, "scripts"));
    const read = "export const value = process.env.NOT_IN_THE_CATALOG;\n";
    writeFileSync(path.join(root, "scripts/a.ts"), read);
    writeFileSync(path.join(root, "scripts/env-tool.test.ts"), read);
    writeFileSync(path.join(root, "outside.ts"), read);
    expect(
      uncatalogedUsagesIn(root, [
        "scripts/a.ts",
        "scripts/env-tool.test.ts",
        "outside.ts",
        "scripts/deleted.ts",
      ]),
    ).toEqual([{ file: "scripts/a.ts", line: 1, name: "NOT_IN_THE_CATALOG" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
