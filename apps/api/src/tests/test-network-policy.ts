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

/**
 * One spelling per host: a URL writes an IPv6 address in brackets, a socket
 * without them, and a name may end in the dot of the root.
 */
const plainHost = (host: string): string => {
  const bare = (
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host
  ).toLowerCase();
  const name = bare.replace(/\.$/u, "");
  // With that dot an address becomes a name, which the resolver asks for.
  return isIP(name) === 0 ? name : bare;
};

/** The host of a service, named by a URL, as `host:port` or alone. */
const serviceHost = (value: string): string => {
  const url = URL.parse(value.includes("://") ? value : `tcp://${value}`);
  // An IPv6 address without brackets parses as neither.
  return plainHost(url === null ? value : url.hostname);
};

const isThisMachine = (host: string): boolean => {
  const family = isIP(host);
  // Every name under `localhost` is this machine's as well (RFC 6761).
  return family === 0
    ? host === "localhost" || host.endsWith(".localhost")
    : thisMachine.check(host, family === 6 ? "ipv6" : "ipv4");
};

/**
 * Endings of names that are not found (RFC 6761): `.invalid` anywhere, `.test`
 * unless a network defines some. A test run defines none but its services.
 */
const RESERVED_ENDINGS = [".test", ".invalid"] as const;

/** Which hosts an API test may connect to in a run with this `network`. */
export const testNetworkPolicy = (
  environment: Readonly<Record<string, string | undefined>>,
  network: ApiTestNetwork,
) => {
  const services = new Set(
    TEST_SERVICE_VARIABLES.map((name) =>
      serviceHost(environment[name] ?? ""),
    ).filter((host) => host !== ""),
  );
  return {
    allows: (host: string): boolean => {
      const plain = plainHost(host);
      return (
        network === "live-sources" ||
        isThisMachine(plain) ||
        services.has(plain)
      );
    },
    /** Whether a name query for `host` can only be answered "not found". */
    isNotFound: (host: string): boolean => {
      const name = plainHost(host);
      return (
        RESERVED_ENDINGS.some((ending) => name.endsWith(ending)) &&
        !services.has(name)
      );
    },
  };
};
