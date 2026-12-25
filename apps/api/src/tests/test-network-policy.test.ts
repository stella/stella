import { describe, expect, test } from "bun:test";

import {
  apiTestNetwork,
  testNetworkPolicy,
} from "@/api/tests/test-network-policy";

import packageJson from "../../package.json" with { type: "json" };

const environment = {
  DATABASE_URL: "postgres://stella:stella@database.test.:5432/stella",
  GOTENBERG_URL: "",
  HUGGINGFACE_BASE_URL: "https://models.test",
  REDIS_URL: "valkey:6379",
  S3_ENDPOINT: "http://[fd00::9]:9000",
  SMTP_HOST: "Mail.test",
};
const policy = testNetworkPolicy(environment, "test-services");

describe("hosts an API test may connect to", () => {
  test.each([
    "localhost",
    "LOCALHOST",
    "localhost.",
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

  test.each([
    "database.test",
    "database.test.",
    "mail.test",
    "valkey",
    "fd00::9",
    "[fd00::9]",
  ])("allows the test service %s", (host) => {
    expect(policy.allows(host)).toBe(true);
    expect(policy.isNotFound(host)).toBe(false);
  });

  test.each([
    ["mail:1025", "mail"],
    ["mail", "mail"],
    ["10.0.0.8:1025", "10.0.0.8"],
    ["[fd00::9]:1025", "fd00::9"],
    ["fd00::9", "fd00::9"],
    ["postgres://user:secret@db.test/stella", "db.test"],
  ])("reads the host of a service written as %s", (value, host) => {
    const named = testNetworkPolicy({ SMTP_HOST: value }, "test-services");
    expect(named.allows(host)).toBe(true);
  });

  test("a service given as an address allows no name like it", () => {
    const named = testNetworkPolicy({ SMTP_HOST: "10.0.0.8" }, "test-services");
    expect(named.allows("10.0.0.8.")).toBe(false);
  });

  test("a service that names no host allows none", () => {
    const local = testNetworkPolicy(
      { DATABASE_URL: "postgres:///stella" },
      "test-services",
    );
    expect(local.allows("")).toBe(false);
  });

  test.each([
    "models.test",
    "api.example.com",
    "localhost.example.com",
    "notlocalhost",
    "127.0.0.1.",
    "10.0.0.8",
    "169.254.169.254",
    "::ffff:10.0.0.8",
    "",
  ])("refuses %p", (host) => {
    expect(policy.allows(host)).toBe(false);
  });

  test.each(["idp.test", "a.b.invalid", "IDP.Test", "idp.test.", "x.invalid."])(
    "knows that %s is not found",
    (host) => {
      expect(policy.isNotFound(host)).toBe(true);
    },
  );

  test.each([
    "idp.mytest",
    "mytest",
    "test.example.com",
    "example.com",
    "localhost",
    "",
  ])("leaves open whether %p is found", (host) => {
    expect(policy.isNotFound(host)).toBe(false);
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
