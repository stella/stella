import { BlockList, isIP } from "node:net";

import type { envBaseServerSchema } from "../env-base-schema";
import type { envConverter } from "../env-converter";
import type { envApiServerSchema } from "../env-schema";
import { isLoopbackHostname } from "../lib/secure-service-url";

type EnvironmentName =
  | keyof typeof envApiServerSchema
  | keyof typeof envBaseServerSchema
  | keyof typeof envConverter;

/** The variables that name a service the API test runners start. */
const TEST_SERVICE_VARIABLES = [
  "DATABASE_URL",
  "REDIS_URL",
  "S3_ENDPOINT",
  "SMTP_HOST",
  "GOTENBERG_URL",
  "CORPUS_INDEX_Q09_ENDPOINT",
  "CORPUS_INDEX_Q09_SEARCH_ENDPOINT",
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
  return family === 0
    ? isLoopbackHostname(host)
    : thisMachine.check(host, family === 6 ? "ipv6" : "ipv4");
};

/**
 * Which hosts an API test may connect to: this machine, and the services
 * `environment` names.
 */
export const testNetworkPolicy = (
  environment: Readonly<Record<string, string | undefined>>,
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
      return isThisMachine(bare) || services.has(bare);
    },
  };
};
