import { describe, expect, test } from "bun:test";

import {
  apiTestNetwork,
  testNetworkPolicy,
} from "@/api/tests/test-network-policy";

import packageJson from "../../package.json" with { type: "json" };

const environment = {
  DATABASE_URL: "postgres://stella:stella@database.test:5432/stella",
  GOTENBERG_URL: "",
  HUGGINGFACE_BASE_URL: "https://models.test",
  S3_ENDPOINT: "http://[fd00::9]:9000",
  SMTP_HOST: "Mail.test",
};
const policy = testNetworkPolicy(environment, "test-services");

describe("hosts an API test may connect to", () => {
  test.each([
    "localhost",
    "LOCALHOST",
    "api.localhost",
    "127.0.0.1",
    "127.8.8.8",
    "0.0.0.0",
    "::1",
    "[::1]",
    "[::]",
    "::ffff:127.0.0.1",
  ])("allows this machine as %s", (host) => {
    expect(policy.allows(host)).toBe(true);
  });

  test.each(["database.test", "mail.test", "fd00::9", "[fd00::9]"])(
    "allows the test service %s",
    (host) => {
      expect(policy.allows(host)).toBe(true);
    },
  );

  test.each([
    "models.test",
    "api.example.com",
    "localhost.example.com",
    "notlocalhost",
    "10.0.0.8",
    "169.254.169.254",
    "::ffff:10.0.0.8",
    "",
  ])("refuses %p", (host) => {
    expect(policy.allows(host)).toBe(false);
  });

  test.each(["idp.test", "a.b.invalid", "IDP.Test", "idp.test.", "x.invalid."])(
    "knows that %s never exists",
    (host) => {
      expect(policy.neverExists(host)).toBe(true);
    },
  );

  test.each([
    "idp.mytest",
    "mytest",
    "test.example.com",
    "example.com",
    "localhost",
    // The run starts a service under this name.
    "database.test",
    "database.test.",
    "",
  ])("leaves open whether %p exists", (host) => {
    expect(policy.neverExists(host)).toBe(false);
  });

  test("allows every host in a run that reads live sources", () => {
    const live = testNetworkPolicy(environment, "live-sources");
    expect(live.allows("api.example.com")).toBe(true);
  });

  test.each(Object.entries(packageJson.ciGateTestRunners))(
    "the entry of %s declares a network that exists",
    (_script, { network }) => {
      expect<string>(apiTestNetwork(network)).toBe(network);
    },
  );

  test("reads the declared network, refusing a name it does not know", () => {
    expect(apiTestNetwork("live-sources")).toBe("live-sources");
    expect(() => apiTestNetwork("live")).toThrow(
      "Unknown API test network live",
    );
  });
});
