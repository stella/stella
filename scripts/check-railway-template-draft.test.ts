import { describe, expect, test } from "bun:test";

import {
  extraVariableViolations,
  serviceDeployViolations,
  serviceNetworkingViolations,
  serviceSourceViolations,
  templateLookup,
} from "./check-railway-template-draft";

const REPOSITORY = "https://github.com/stella/stella";

describe("templateLookup", () => {
  test("a published template is read by code, a draft by id", () => {
    expect(templateLookup({ code: " stella " })).toEqual({
      by: "code",
      code: "stella",
    });
    expect(templateLookup({ template: "draft-id" })).toEqual({
      by: "id",
      id: "draft-id",
    });
  });

  test("exactly one of --template and --code is required", () => {
    expect(() => templateLookup({})).toThrow("--template or --code");
    expect(() => templateLookup({ template: " ", code: "" })).toThrow(
      "--template or --code",
    );
    expect(() => templateLookup({ template: "id", code: "stella" })).toThrow(
      "not both",
    );
  });
});

describe("extraVariableViolations", () => {
  test("names every draft variable the manifest does not list", () => {
    expect(
      extraVariableViolations({
        draftService: {
          variables: {
            DATABASE_URL: {},
            SSL_CERT_DAYS: {},
            DATABASE_PUBLIC_URL: {},
          },
        },
        serviceName: "Postgres",
        expected: ["DATABASE_URL"],
      }),
    ).toEqual([
      "Postgres.DATABASE_PUBLIC_URL is in the template draft but not in railway/template-manifest.json",
      "Postgres.SSL_CERT_DAYS is in the template draft but not in railway/template-manifest.json",
    ]);
  });

  test("a draft holding exactly the manifest's variables passes", () => {
    expect(
      extraVariableViolations({
        draftService: { variables: { REDIS_URL: {} } },
        serviceName: "Redis",
        expected: ["REDIS_URL", "REDISPORT"],
      }),
    ).toEqual([]);
  });
});

describe("serviceNetworkingViolations", () => {
  test("a TCP proxy fails in either serialized shape", () => {
    for (const tcpProxies of [{ "5432": {} }, [{ applicationPort: 5432 }]]) {
      expect(
        serviceNetworkingViolations({
          draftService: { networking: { tcpProxies } },
          serviceName: "Postgres",
          publicNetworking: false,
        }),
      ).toEqual([
        "Postgres exposes a TCP proxy in the template draft; it must stay on the private network",
      ]);
    }
  });

  test("a public domain appears exactly where the manifest asks", () => {
    const withDomain = {
      networking: { serviceDomains: { "<hasDomain>": {} } },
    };
    expect(
      serviceNetworkingViolations({
        draftService: withDomain,
        serviceName: "gotenberg",
        publicNetworking: false,
      }),
    ).toEqual([
      "gotenberg has a public domain in the template draft; railway/template-manifest.json keeps it private",
    ]);
    expect(
      serviceNetworkingViolations({
        draftService: {},
        serviceName: "api",
        publicNetworking: true,
      }),
    ).toEqual(["api has no public domain in the template draft"]);
    expect(
      serviceNetworkingViolations({
        draftService: withDomain,
        serviceName: "api",
        publicNetworking: true,
      }),
    ).toEqual([]);
  });
});

describe("serviceDeployViolations", () => {
  const configDeploy = {
    healthcheckPath: "/ready",
    preDeployCommand: ["bun /app/apps/api/src/db/migrate.js"],
  };

  test("a stale readiness path and migration command fail", () => {
    expect(
      serviceDeployViolations({
        draftService: {
          deploy: {
            healthcheckPath: "/health",
            preDeployCommand: ["bun src/db/migrate.ts"],
            startCommand: null,
          },
        },
        serviceName: "api",
        configFile: "/railway/api.railway.json",
        configDeploy,
      }),
    ).toEqual([
      'api.deploy.healthcheckPath is "/health" in the template draft; /railway/api.railway.json sets "/ready"',
      'api.deploy.preDeployCommand is ["bun src/db/migrate.ts"] in the template draft; /railway/api.railway.json sets ["bun /app/apps/api/src/db/migrate.js"]',
    ]);
  });

  test("a command stored as a string matches the same command as a list", () => {
    expect(
      serviceDeployViolations({
        draftService: {
          deploy: {
            healthcheckPath: "/ready",
            preDeployCommand: "bun /app/apps/api/src/db/migrate.js",
          },
        },
        serviceName: "api",
        configFile: "/railway/api.railway.json",
        configDeploy,
      }),
    ).toEqual([]);
  });

  test("an empty setting reads as unset", () => {
    expect(
      serviceDeployViolations({
        draftService: {
          deploy: {
            healthcheckPath: "",
            preDeployCommand: [],
            startCommand: "",
          },
        },
        serviceName: "file-derivative-worker",
        configFile: "/railway/file-derivative-worker.railway.json",
        configDeploy: {},
      }),
    ).toEqual([]);
  });

  test("a start command the config file does not set must be absent", () => {
    expect(
      serviceDeployViolations({
        draftService: { deploy: { startCommand: "bun run start" } },
        serviceName: "Postgres",
        configFile: "/railway/postgres.railway.json",
        configDeploy: {},
      }),
    ).toEqual([
      'Postgres.deploy.startCommand is "bun run start" in the template draft; /railway/postgres.railway.json sets null',
    ]);
  });
});

describe("serviceSourceViolations", () => {
  test("a service the repository builds may not come from an image", () => {
    expect(
      serviceSourceViolations({
        draftService: {
          source: { image: "ghcr.io/railwayapp-templates/postgres-ssl:18" },
        },
        serviceName: "Postgres",
        repository: REPOSITORY,
      }),
    ).toEqual([
      `Postgres builds from ghcr.io/railwayapp-templates/postgres-ssl:18 in the template draft; expected ${REPOSITORY}`,
    ]);
    for (const repo of [REPOSITORY, "stella/stella", `${REPOSITORY}.git`]) {
      expect(
        serviceSourceViolations({
          draftService: { source: { repo } },
          serviceName: "api",
          repository: REPOSITORY,
        }),
      ).toEqual([]);
    }
    expect(
      serviceSourceViolations({
        draftService: { source: { repo: "https://github.com/someone/fork" } },
        serviceName: "api",
        repository: REPOSITORY,
      }),
    ).toEqual([
      `api builds from https://github.com/someone/fork in the template draft; expected ${REPOSITORY}`,
    ]);
  });
});
