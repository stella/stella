import { describe, expect, test } from "bun:test";

import {
  hasSecureDatabaseTransport,
  resolveDatabasePasswordSecret,
  resolveDatabaseUrl,
  resolveMaintenanceDatabase,
} from "@/api/db-url";

const components = {
  DB_HOST: "db.example",
  DB_PORT: "5432",
  DB_USER: "appuser",
  DB_PASSWORD: "pw",
  DB_NAME: "appdb",
};

describe("resolveDatabasePasswordSecret", () => {
  const url = "postgres://appuser:pw@db.example:5432/appdb?sslmode=require";
  const resolve = (secretArn: string | undefined) =>
    resolveDatabasePasswordSecret({
      ...components,
      DB_PASSWORD_SECRET_ARN: secretArn,
    });

  test.each([undefined, "", " "])("is absent without an ARN: %p", (arn) => {
    expect(resolve(arn)).toBe(undefined);
  });

  test.each([
    ["arn:aws:secretsmanager:eu-west-1:123456789012:secret:login", "eu-west-1"],
    [
      "arn:aws:secretsmanager:eu-central-2:123456789012:secret:rds!db-0a1b-XyZ123",
      "eu-central-2",
    ],
    [
      "arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:login",
      "us-gov-west-1",
    ],
  ])("takes the region of %s", (secretArn, region) => {
    expect(resolve(secretArn)).toEqual({ secretArn, region, url });
  });

  test.each([
    "login",
    "arn:aws:s3:eu-west-1:123456789012:secret:login",
    "arn:aws-cn:secretsmanager:cn-north-1:123456789012:secret:login",
    "arn:aws:secretsmanager:-:123456789012:secret:login",
  ])("refuses %s", (secretArn) => {
    expect(() => resolve(secretArn)).toThrow("not the ARN of a secret");
  });

  test("refuses a database URL without a login", () => {
    expect(() =>
      resolveDatabasePasswordSecret({
        DATABASE_URL: "postgres://db.example/appdb",
        DB_PASSWORD_SECRET_ARN:
          "arn:aws:secretsmanager:eu-west-1:123456789012:secret:login",
      }),
    ).toThrow("needs a database URL with a login");
  });
});

describe("resolveMaintenanceDatabase", () => {
  const deployed = {
    ...components,
    DB_HOST: "fixture-db.abcdefgh1234.eu-west-1.rds.amazonaws.com",
    DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "fixture-db",
    AWS_REGION: "eu-west-1",
  };

  test("uses the deployed endpoint for the database and the metric target", () => {
    expect(resolveMaintenanceDatabase(deployed)).toEqual({
      url: "postgres://appuser:pw@fixture-db.abcdefgh1234.eu-west-1.rds.amazonaws.com:5432/appdb?sslmode=require",
      ebs: { type: "enabled", instanceIdentifier: "fixture-db" },
    });
  });

  test.each([
    ["URL override", { DATABASE_URL: "postgres://other/db" }],
    ["empty URL override", { DATABASE_URL: "" }],
    ["disabled signal", { DB_LOAD_GATE_EBS_SIGNAL: "disabled" }],
    ["missing identifier", { DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: undefined }],
    ["different identifier", { DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "other" }],
    ["different region", { AWS_REGION: "eu-west-2" }],
    ["non-instance endpoint", { DB_HOST: "fixture-db.example" }],
  ] as const)("refuses %s", (_label, settings) => {
    expect(() =>
      resolveMaintenanceDatabase({ ...deployed, ...settings }),
    ).toThrow("Selected maintenance requires");
  });
});

describe("resolveDatabaseUrl", () => {
  test.each([["postgres://x/y"], ["postgresql://x/y"]])(
    "returns supported DATABASE_URL unchanged: %s",
    (databaseUrl) => {
      expect(
        resolveDatabaseUrl({ DATABASE_URL: databaseUrl, ...components }),
      ).toBe(databaseUrl);
    },
  );

  test.each([["not a URL"], ["://missing-scheme"]])(
    "throws on malformed DATABASE_URL: %s",
    (databaseUrl) => {
      expect(() => resolveDatabaseUrl({ DATABASE_URL: databaseUrl })).toThrow(
        "DATABASE_URL is not a valid URL",
      );
    },
  );

  test.each([["https://x/y"], ["mysql://x/y"]])(
    "throws on unsupported DATABASE_URL protocol: %s",
    (databaseUrl) => {
      expect(() => resolveDatabaseUrl({ DATABASE_URL: databaseUrl })).toThrow(
        "DATABASE_URL must use the postgres:// or postgresql:// scheme",
      );
    },
  );

  test.each([["postgres:db.example"], ["postgresql:db.example"]])(
    "throws when DATABASE_URL omits the scheme separator: %s",
    (databaseUrl) => {
      expect(() => resolveDatabaseUrl({ DATABASE_URL: databaseUrl })).toThrow(
        "DATABASE_URL must use the postgres:// or postgresql:// scheme",
      );
    },
  );

  test.each([
    ["postgres://stella:pw@db.example/app"],
    ["postgres://STELLA:pw@db.example/app"],
    ["postgres://st%65lla:pw@db.example/app"],
  ])("rejects the reserved RLS login: %s", (databaseUrl) => {
    expect(() => resolveDatabaseUrl({ DATABASE_URL: databaseUrl })).toThrow(
      "Database login must not use the reserved stella RLS role",
    );
  });

  test("returns undefined when nothing is set", () => {
    expect(resolveDatabaseUrl({})).toBeUndefined();
  });

  test("assembles URL from components with sslmode=require by default", () => {
    expect(resolveDatabaseUrl(components)).toBe(
      "postgres://appuser:pw@db.example:5432/appdb?sslmode=require",
    );
  });

  test("respects DB_SSLMODE override", () => {
    expect(
      resolveDatabaseUrl({ ...components, DB_SSLMODE: "verify-full" }),
    ).toBe("postgres://appuser:pw@db.example:5432/appdb?sslmode=verify-full");
  });

  test("rejects the reserved RLS login in component settings", () => {
    expect(() =>
      resolveDatabaseUrl({ ...components, DB_USER: "stella" }),
    ).toThrow("Database login must not use the reserved stella RLS role");
  });

  test("percent-encodes credentials with reserved characters", () => {
    expect(
      resolveDatabaseUrl({
        ...components,
        DB_USER: "user@host",
        DB_PASSWORD: "p@ss:w/rd?#",
      }),
    ).toBe(
      "postgres://user%40host:p%40ss%3Aw%2Frd%3F%23@db.example:5432/appdb?sslmode=require",
    );
  });

  test.each([
    ["team%owner", "team%25owner"],
    ["%73tella", "%2573tella"],
  ])(
    "treats component DB_USER as literal input: %s",
    (databaseUser, encodedDatabaseUser) => {
      expect(resolveDatabaseUrl({ ...components, DB_USER: databaseUser })).toBe(
        `postgres://${encodedDatabaseUser}:pw@db.example:5432/appdb?sslmode=require`,
      );
    },
  );

  test("percent-encodes the database name (path segment)", () => {
    expect(
      resolveDatabaseUrl({
        ...components,
        DB_NAME: "appdb?sslmode=disable",
      }),
    ).toBe(
      "postgres://appuser:pw@db.example:5432/appdb%3Fsslmode%3Ddisable?sslmode=require",
    );
  });

  test("preserves bracketed IPv6 host literals", () => {
    expect(resolveDatabaseUrl({ ...components, DB_HOST: "[::1]" })).toBe(
      "postgres://appuser:pw@[::1]:5432/appdb?sslmode=require",
    );
  });

  test("allows empty DB_PASSWORD", () => {
    expect(resolveDatabaseUrl({ ...components, DB_PASSWORD: "" })).toBe(
      "postgres://appuser:@db.example:5432/appdb?sslmode=require",
    );
  });

  test("flags DB_PASSWORD as missing when unset, not when empty", () => {
    expect(() =>
      resolveDatabaseUrl({
        DB_HOST: "db.example",
        DB_PORT: "5432",
        DB_USER: "appuser",
        DB_NAME: "appdb",
      }),
    ).toThrow(/DB_PASSWORD/u);
  });

  test("throws when components are partially set", () => {
    expect(() =>
      resolveDatabaseUrl({ DB_HOST: "db.example", DB_USER: "appuser" }),
    ).toThrow(/incomplete.*DB_PORT.*DB_PASSWORD.*DB_NAME/u);
  });

  test.each([["disable"], ["allow"], ["prefer"], ["bogus"]])(
    "throws on DB_SSLMODE=%s",
    (sslmode) => {
      expect(() =>
        resolveDatabaseUrl({ ...components, DB_SSLMODE: sslmode }),
      ).toThrow(/DB_SSLMODE must be one of/u);
    },
  );

  test.each([["require"], ["verify-ca"], ["verify-full"]])(
    "accepts DB_SSLMODE=%s",
    (sslmode) => {
      expect(resolveDatabaseUrl({ ...components, DB_SSLMODE: sslmode })).toBe(
        `postgres://appuser:pw@db.example:5432/appdb?sslmode=${sslmode}`,
      );
    },
  );

  test.each([
    ["db.example/x"],
    ["db.example?sslmode=disable"],
    ["db.example#frag"],
    ["a@b"],
    ["db .example"],
  ])("throws on DB_HOST containing URL delimiter: %s", (host) => {
    expect(() => resolveDatabaseUrl({ ...components, DB_HOST: host })).toThrow(
      /DB_HOST must not contain URL delimiters/u,
    );
  });

  test.each([["abc"], ["5432a"], ["1 2"], ["-5432"]])(
    "throws on non-numeric DB_PORT=%s",
    (port) => {
      expect(() =>
        resolveDatabaseUrl({ ...components, DB_PORT: port }),
      ).toThrow(/DB_PORT must be numeric/u);
    },
  );
});

describe("hasSecureDatabaseTransport", () => {
  test.each([
    "postgres://owner:password@db.example.com/stella?sslmode=require",
    "postgres://owner:password@db.example.com/stella?sslmode=verify-ca",
    "postgres://owner:password@db.example.com/stella?sslmode=verify-full",
    "postgres://owner:password@localhost/stella?sslmode=disable",
    "postgres://owner:password@127.0.0.1/stella",
    "postgres://owner:password@[::1]/stella",
    "postgres://owner:password@postgres.railway.internal/stella",
  ])("accepts encrypted or loopback database transport: %s", (databaseUrl) => {
    expect(hasSecureDatabaseTransport(databaseUrl)).toBe(true);
  });

  test.each([
    "postgres://owner:password@db.example.com/stella",
    "postgres://owner:password@db.example.com/stella?sslmode=disable",
    "postgres://owner:password@db.example.com/stella?sslmode=prefer",
    "postgres://owner:password@db.example.com/stella?sslmode=require&sslmode=disable",
    "postgres://owner:password@db.example.com/stella?sslmode=disable&sslmode=require",
    "postgres://owner:password@db.example.com/stella?sslmode=require&sslmode=verify-full",
    "postgres://owner:password@railway.internal/stella",
    "postgres://owner:password@postgres.railway.internal.example.com/stella",
  ])("rejects remote database transport without TLS: %s", (databaseUrl) => {
    expect(hasSecureDatabaseTransport(databaseUrl)).toBe(false);
  });
});
