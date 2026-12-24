import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const OUTSIDE = "outside.example.test";
const IMPORTS = `
  import { expect, test } from "bun:test";
  import dns, { lookup, Resolver } from "node:dns/promises";
  import http, { request } from "node:http";
  import https from "node:https";
  import net from "node:net";
  import { tmpdir } from "node:os";
  import path from "node:path";
  import tls from "node:tls";
  const failed = (connection) =>
    new Promise((resolve) => connection.once("error", resolve));
`;

const runFixture = (body: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), "api-network-guard-"));
  const fixture = path.join(directory, "network-guard-fixture.test.ts");
  writeFileSync(fixture, `${IMPORTS}${body}`);
  const result = Bun.spawnSync({
    // The package's bunfig.toml loads the guard into every run.
    cmd: [process.execPath, "test", fixture],
    cwd: path.join(import.meta.dirname, ".."),
    env: process.env,
    stderr: "pipe",
    stdout: "pipe",
  });
  rmSync(directory, { recursive: true, force: true });
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  };
};

const REFUSAL =
  /API test \S*network-guard-fixture\.test\.ts connects to outside\.example\.test\./u;

describe("a connection outside this machine fails its test", () => {
  // The code under test handles each failure, as a caller with a fallback
  // does; the test still fails, and the output names the file and the host.
  test.each([
    ["fetch", `await fetch("https://${OUTSIDE}/v1").catch(() => null);`],
    [
      "fetch with a Request",
      `await fetch(new Request("https://${OUTSIDE}/v1")).catch(() => null);`,
    ],
    ["fetch.preconnect", `fetch.preconnect("https://${OUTSIDE}");`],
    ["http.request", `await failed(request("http://${OUTSIDE}/"));`],
    ["http.get", `await failed(http.get({ host: "${OUTSIDE}" }));`],
    ["https.request", `await failed(https.request("https://${OUTSIDE}/"));`],
    ["net.connect", `await failed(net.connect(443, "${OUTSIDE}"));`],
    ["tls.connect", `await failed(tls.connect(443, "${OUTSIDE}"));`],
    ["dns lookup", `await lookup("${OUTSIDE}").catch(() => null);`],
    [
      "dns resolver",
      `await new Resolver().resolveMx("${OUTSIDE}").catch(() => null);`,
    ],
  ])("%s", (_name, body) => {
    const fixture = runFixture(
      `test("handles the failure", async () => { ${body} });`,
    );

    expect(fixture.output).toMatch(REFUSAL);
    expect(fixture.exitCode).not.toBe(0);
  });

  test("a pinned address outside this machine", () => {
    const fixture = runFixture(`
      test("handles the failure", async () => {
        const pinned = (host, options, callback) =>
          options.all
            ? callback(null, [{ address: "192.0.2.7", family: 4 }])
            : callback(null, "192.0.2.7", 4);
        await failed(request({ host: "${OUTSIDE}", lookup: pinned }));
      });
    `);

    expect(fixture.output).toContain("connects to 192.0.2.7.");
    expect(fixture.exitCode).not.toBe(0);
  });

  test("a connection opened outside any test", () => {
    const fixture = runFixture(`
      await fetch("https://${OUTSIDE}/v1").catch(() => null);
      test("connects nowhere", () => { expect(1).toBe(1); });
    `);

    expect(fixture.output).toMatch(REFUSAL);
    expect(fixture.exitCode).not.toBe(0);
  });
});

test("reaches servers on this machine", () => {
  const fixture = runFixture(`
    test("connects", async () => {
      using server = Bun.serve({ port: 0, fetch: () => new Response("here") });
      expect(await (await fetch(server.url)).text()).toBe("here");
      const read = (options) =>
        new Promise((resolve, reject) => {
          request(options, async (response) => {
            resolve(await new Response(response).text());
          }).once("error", reject).end();
        });
      expect(await read({ host: "127.0.0.1", port: server.port })).toBe("here");
      const pinned = (host, options, callback) =>
        options.all
          ? callback(null, [{ address: "127.0.0.1", family: 4 }])
          : callback(null, "127.0.0.1", 4);
      expect(
        await read({ host: "${OUTSIDE}", lookup: pinned, port: server.port }),
      ).toBe("here");
      const unix = path.join(tmpdir(), \`guard-\${process.pid}.sock\`);
      using socketFile = Bun.serve({ unix, fetch: () => new Response("file") });
      expect(
        await (await fetch("http://${OUTSIDE}/", { unix })).text(),
      ).toBe("file");
      expect(await (await fetch("data:text/plain,inline")).text()).toBe("inline");
      expect((await lookup("localhost")).address).toMatch(/^(?:127\\.|::1)/u);
    });
  `);

  expect(fixture.output).toContain("1 pass");
  expect(fixture.exitCode).toBe(0);
});
