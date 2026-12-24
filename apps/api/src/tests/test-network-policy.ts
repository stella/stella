import { panic } from "better-result";
import { BlockList, isIP } from "node:net";

import type { envBaseServerSchema } from "../env-base-schema";
import type { envConverter } from "../env-converter";
import type { envApiServerSchema } from "../env-schema";

type EnvironmentName =
  | keyof typeof envApiServerSchema
  | keyof typeof envBaseServerSchema
  | keyof typeof envConverter;

const API_TEST_NETWORKS = ["test-services", "live-sources"] as const;

/**
 * What the tests of a run may connect to beside this machine: the services
 * the test environment names, or live sources as well. `ciGateTestRunners`
 * in `apps/api/package.json` declares it for each gated runner.
 */
export type ApiTestNetwork = (typeof API_TEST_NETWORKS)[number];

export const apiTestNetwork = (declared: string): ApiTestNetwork =>
  API_TEST_NETWORKS.find((network) => network === declared) ??
  panic(
    `Unknown API test network ${declared}; use one of ${API_TEST_NETWORKS.join(", ")}`,
  );

/** The variables that name a service the API test runners start. */
const TEST_SERVICE_VARIABLES = [
  "DATABASE_URL",
  "REDIS_URL",
  "S3_ENDPOINT",
  "SMTP_HOST",
  "GOTENBERG_URL",
] as const satisfies readonly EnvironmentName[];

// The unspecified address, as a server listening on every interface reports
// it, connects to this machine too.
const thisMachine = new BlockList();
thisMachine.addSubnet("127.0.0.0", 8, "ipv4");
thisMachine.addAddress("0.0.0.0", "ipv4");
thisMachine.addAddress("::1", "ipv6");
thisMachine.addAddress("::", "ipv6");

/** A URL writes an IPv6 address in brackets, a socket without them. */
const bareHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const isThisMachine = (host: string): boolean => {
  const family = isIP(host);
  // Every name under `localhost` is this machine's as well (RFC 6761).
  return family === 0
    ? host === "localhost" || host.endsWith(".localhost")
    : thisMachine.check(host, family === 6 ? "ipv6" : "ipv4");
};

/** Endings no existing name has, reserved for uses like tests (RFC 6761). */
const RESERVED_ENDINGS = [".test", ".invalid"] as const;

/** Which hosts an API test may connect to in a run with this `network`. */
export const testNetworkPolicy = (
  environment: Readonly<Record<string, string | undefined>>,
  network: ApiTestNetwork,
) => {
  const services = new Set(
    TEST_SERVICE_VARIABLES.flatMap((name) => {
      const value = environment[name];
      if (value === undefined || value === "") {
        return [];
      }
      const host = URL.canParse(value) ? new URL(value).hostname : value;
      return [bareHost(host).toLowerCase()];
    }),
  );
  return {
    allows: (host: string): boolean => {
      const bare = bareHost(host).toLowerCase();
      return (
        network === "live-sources" || isThisMachine(bare) || services.has(bare)
      );
    },
    /** Whether DNS answers every query for `host` with "not found". */
    neverExists: (host: string): boolean => {
      const name = host.toLowerCase().replace(/\.$/u, "");
      return (
        RESERVED_ENDINGS.some((ending) => name.endsWith(ending)) &&
        !services.has(name)
      );
    },
  };
};
