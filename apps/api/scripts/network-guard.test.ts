import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";

import { escapeRegExp } from "@stll/text-normalize";

import packageJson from "../package.json" with { type: "json" };
import { apiTestNetwork } from "../src/tests/test-network-policy";
import { runTestBatches } from "./run-gated-tests";

const OUTSIDE = "outside.example.test";
/** A name only DNS knows about: it merely ends in the letters "test". */
const OUTSIDE_NAME = "outside.mytest";
const API_ROOT = path.join(import.meta.dirname, "..");
const IMPORTS = `
  import { afterAll, expect, test } from "bun:test";
  import dnsCallbacks from "node:dns";
  import dns, { lookup, Resolver } from "node:dns/promises";
  import http, { request } from "node:http";
  import http2 from "node:http2";
  import https from "node:https";
  import net from "node:net";
  import { tmpdir } from "node:os";
  import path from "node:path";
  import tls from "node:tls";
  import { promisify } from "node:util";
  const socketFile = path.join(tmpdir(), \`guard-\${process.pid}.sock\`);
  const failed = (connection) =>
    new Promise((resolve) => connection.once("error", resolve));
  // A proxy on this machine that answers for the host outside, so no request
  // of a fixture leaves the machine, and redirects there from everywhere else.
  const proxied = async (use) => {
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (incoming) =>
        incoming.headers.get("host") === "${OUTSIDE}"
          ? new Response("stand-in")
          : Response.redirect("http://${OUTSIDE}/after", 302),
    });
    await use("http://127.0.0.1:" + server.port);
  };
`;

/** Test files by name, written to a directory of their own for one run. */
type FixtureFiles = Readonly<Record<string, string>>;

const FIXTURE = "network-guard-fixture.test.ts";

const withFixtureFiles = async <T>(
  files: FixtureFiles,
  run: (paths: readonly string[]) => Promise<T>,
): Promise<T> => {
  const directory = mkdtempSync(path.join(tmpdir(), "api-network-guard-"));
  try {
    return await run(
      Object.entries(files).map(([name, body]) => {
        const fixture = path.join(directory, name);
        writeFileSync(fixture, `${IMPORTS}${body}`);
        return fixture;
      }),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const finished = async (child: Bun.Subprocess<"ignore", "pipe", "pipe">) => {
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
};

const runFixtures = async (
  files: FixtureFiles,
  environment: Readonly<Record<string, string>> = {},
) =>
  await withFixtureFiles(files, async (paths) =>
    finished(
      Bun.spawn({
        // The package's bunfig.toml loads the guard into every run.
        cmd: [process.execPath, "test", ...paths],
        cwd: API_ROOT,
        env: { ...process.env, ...environment },
        stdin: "ignore",
        stderr: "pipe",
        stdout: "pipe",
      }),
    ),
  );

const runFixture = async (body: string) =>
  await runFixtures({ [FIXTURE]: body });

const refusalWhile = (file: string, host = OUTSIDE) =>
  new RegExp(
    `Connection to ${escapeRegExp(host)} refused while \\S*${escapeRegExp(file)} was running`,
    "u",
  );
const REFUSAL = refusalWhile(FIXTURE);

describe("a connection outside this machine fails its test", () => {
  // The code under test handles each failure, as a caller with a fallback
  // does; the test still fails, and the output names the file and the host.
  test.each([
    ["fetch", `await fetch("https://${OUTSIDE}/v1").catch(() => null);`],
    [
      "fetch with a Request",
      `await fetch(new Request("https://${OUTSIDE}/v1")).catch(() => null);`,
    ],
    ...['""', "null", "false"].map((unix) => [
      `fetch with ${unix} for a socket file`,
      `await fetch("http://${OUTSIDE}/", { unix: ${unix} }).catch(() => null);`,
    ]),
    [
      "fetch that a server on this machine redirects",
      `await proxied(async (proxy) => {
        await fetch(proxy, { proxy }).catch(() => null);
      });`,
    ],
    [
      "fetch through a proxy",
      `await fetch("http://127.0.0.1:9/", {
        proxy: "http://${OUTSIDE}:3128",
      }).catch(() => null);`,
    ],
    ["fetch.preconnect", `fetch.preconnect("https://${OUTSIDE}");`],
    [
      "WebSocket",
      `try { new WebSocket("wss://${OUTSIDE}/live"); } catch { /* handled */ }`,
    ],
    [
      "WebSocket through a proxy",
      `try {
        new WebSocket("ws://127.0.0.1:9/", {
          proxy: { url: "http://${OUTSIDE}:3128" },
        });
      } catch { /* handled */ }`,
    ],
    [
      "Bun.connect",
      `await Bun.connect({
        hostname: "${OUTSIDE}", port: 443, socket: { data() {} },
      }).catch(() => null);`,
    ],
    ["http.request", `await failed(request("http://${OUTSIDE}/"));`],
    ["http.get", `await failed(http.get({ host: "${OUTSIDE}" }));`],
    ["https.request", `await failed(https.request("https://${OUTSIDE}/"));`],
    ["http2.connect", `await failed(http2.connect("https://${OUTSIDE}"));`],
    ["net.connect", `await failed(net.connect(443, "${OUTSIDE}"));`],
    [
      "net.connect with an empty path",
      `await failed(net.connect({ host: "${OUTSIDE}", path: "", port: 443 }));`,
    ],
    ["tls.connect", `await failed(tls.connect(443, "${OUTSIDE}"));`],
    [
      "http.request that brings the dns lookup along",
      `await failed(
        request({ host: "${OUTSIDE}", lookup: dnsCallbacks.lookup }),
      );`,
    ],
    [
      "http.request whose own lookup wraps the answer",
      `await failed(
        request({
          host: "${OUTSIDE}",
          lookup: (host, options, callback) =>
            dnsCallbacks.lookup(host, options, (cause) =>
              callback(new Error("No address", { cause }))),
        }),
      );`,
    ],
  ])("%s", async (_name, body) => {
    const fixture = await runFixture(
      `test("handles the failure", async () => { ${body} });`,
    );

    expect(fixture.output).toMatch(REFUSAL);
    expect(fixture.exitCode).not.toBe(0);
  });

  test.each([
    ["dns lookup", OUTSIDE_NAME, "lookup(host)"],
    [
      "promisified dns lookup",
      OUTSIDE_NAME,
      "promisify(dnsCallbacks.lookup)(host)",
    ],
    ["dns resolver", OUTSIDE_NAME, "new Resolver().resolveMx(host)"],
    ["reverse lookup", "192.0.2.7", "dns.reverse(host)"],
    ["service lookup", "192.0.2.7", "dns.lookupService(host, 80)"],
  ])("%s", async (_name, host, query) => {
    const fixture = await runFixture(
      `test("handles the failure", async () => {
        const host = "${host}";
        await ${query}.catch(() => null);
      });`,
    );

    expect(fixture.output).toMatch(refusalWhile(FIXTURE, host));
    expect(fixture.exitCode).not.toBe(0);
  });

  test("a pinned address outside this machine", async () => {
    const fixture = await runFixture(`
      test("handles the failure", async () => {
        const pinned = (host, options, callback) =>
          options.all
            ? callback(null, [{ address: "192.0.2.7", family: 4 }])
            : callback(null, "192.0.2.7", 4);
        await failed(request({ host: "${OUTSIDE}", lookup: pinned }));
      });
    `);

    expect(fixture.output).toMatch(refusalWhile(FIXTURE, "192.0.2.7"));
    expect(fixture.exitCode).not.toBe(0);
  });

  // An address of this machine that is not its loopback one: nothing leaves
  // the machine, and the policy does not know it.
  const [ownAddress = ""] = Object.values(networkInterfaces())
    .flat()
    .flatMap((entry) =>
      entry?.family === "IPv4" && !entry.internal ? [entry.address] : [],
    );
  test.skipIf(ownAddress === "")(
    "a request its socket file redirects elsewhere",
    async () => {
      const fixture = await runFixture(`
        test("handles the failure", async () => {
          using elsewhere = Bun.serve({
            hostname: "0.0.0.0", port: 0, fetch: () => new Response("answered"),
          });
          using file = Bun.serve({
            unix: socketFile,
            fetch: () =>
              Response.redirect("http://${ownAddress}:" + elsewhere.port, 302),
          });
          await fetch("http://${OUTSIDE}/", { unix: socketFile })
            .catch(() => null);
        });
      `);

      expect(fixture.output).toMatch(refusalWhile(FIXTURE, ownAddress));
      expect(fixture.exitCode).not.toBe(0);
    },
  );

  test("a connection opened outside any test", async () => {
    const fixture = await runFixture(`
      await fetch("https://${OUTSIDE}/v1").catch(() => null);
      test("connects nowhere", () => { expect(1).toBe(1); });
    `);

    expect(fixture.output).toMatch(REFUSAL);
    expect(fixture.exitCode).not.toBe(0);
  });

  test("a service the run starts and the policy does not list", async () => {
    const fixture = await runFixture(
      `test("asks", async () => { await fetch("http://${OUTSIDE}/"); });`,
    );

    expect(fixture.output).toContain(
      "TEST_SERVICE_VARIABLES (apps/api/src/tests/test-network-policy.ts)",
    );
  });
});

describe("files of one process", () => {
  const INNOCENT = `test("connects nowhere", () => { expect(1).toBe(1); });`;

  test("a connection from the hooks after a file names that file", async () => {
    const run = await runFixtures({
      "first.test.ts": `
        ${INNOCENT}
        afterAll(async () => {
          await fetch("https://${OUTSIDE}/v1").catch(() => null);
        });
      `,
      "second.test.ts": INNOCENT,
      "third.test.ts": INNOCENT,
    });

    expect(run.output).toMatch(refusalWhile("first.test.ts"));
    expect(run.output).not.toMatch(refusalWhile("second.test.ts"));
    expect(run.output).not.toMatch(refusalWhile("third.test.ts"));
    // Reported once, at the change of file.
    expect(run.output).toContain("1 fail");
    expect(run.exitCode).not.toBe(0);
  });

  test("the hooks after the last file are reported as well", async () => {
    const run = await runFixtures({
      "last.test.ts": `
        ${INNOCENT}
        afterAll(async () => {
          await fetch("https://${OUTSIDE}/v1").catch(() => null);
        });
      `,
    });

    expect(run.output).toMatch(refusalWhile("last.test.ts"));
    expect(run.exitCode).not.toBe(0);
  });

  test("work of an earlier file shows its code", async () => {
    const run = await runFixtures({
      "first.test.ts": `
        const askOutside = async () => {
          await fetch("https://${OUTSIDE}/v1").catch(() => null);
        };
        test("leaves work behind", () => { globalThis.leftWork = askOutside; });
      `,
      "second.test.ts": `
        test("runs meanwhile", async () => { await globalThis.leftWork(); });
      `,
    });

    expect(run.output).toMatch(refusalWhile("second.test.ts"));
    // The first frame printed is the caller's, not the guard's own.
    expect(run.output).toMatch(
      /second\.test\.ts was running\n\s+at .*\(\S*first\.test\.ts/u,
    );
    expect(run.exitCode).not.toBe(0);
  });
});

test("a name under a reserved ending is not found, without asking DNS", async () => {
  const fixture = await runFixture(`
    const byCallback = (query) => (...args) =>
      new Promise((resolve) => query(...args, resolve));
    const resolver = new dnsCallbacks.Resolver();
    test.each([
      ["getaddrinfo", lookup],
      ["getaddrinfo", (name) => lookup(name, { all: true })],
      ["getaddrinfo", promisify(dnsCallbacks.lookup)],
      ["getaddrinfo", byCallback(dnsCallbacks.lookup)],
      ["queryA", dns.resolve],
      ["queryMx", (name) => dns.resolve(name, "MX")],
      ["queryAaaa", dns.resolve6],
      ["queryAny", dns.resolveAny],
      ["queryTxt", (name) => new Resolver().resolveTxt(name)],
      ["queryA", byCallback(dnsCallbacks.resolve)],
      ["queryA", byCallback(dnsCallbacks.resolve4)],
      ["querySrv", byCallback(resolver.resolveSrv.bind(resolver))],
    ])("%s", async (syscall, query) => {
      for (const hostname of ["idp.test", "idp.invalid", "idp.test."]) {
        // An answer from DNS takes a turn of the event loop at least.
        const answer = await Promise.race([
          query(hostname).catch((error) => error),
          new Promise((resolve) => setImmediate(resolve, "asked DNS")),
        ]);
        expect(answer).toBeInstanceOf(Error);
        expect(answer).toMatchObject({
          code: "ENOTFOUND",
          hostname,
          message: syscall + " ENOTFOUND " + hostname,
          syscall,
        });
        expect(answer.errno).toBe(syscall === "getaddrinfo" ? -3008 : undefined);
      }
    });
    test("asks about an address", async () => {
      for (const none of ["idp.test", "192.0.2.7/32"]) {
        expect(await dns.reverse(none).catch(({ code }) => code))
          .toBe("EINVAL");
      }
      expect(() => dns.lookupService("idp.test", 80)).toThrow("'address'");
    });
  `);

  expect(fixture.output).toContain("13 pass");
  expect(fixture.exitCode).toBe(0);
});

test("reaches servers on this machine", async () => {
  const fixture = await runFixture(`
    test("connects", async () => {
      using server = Bun.serve({
        port: 0,
        fetch: (incoming, server) =>
          server.upgrade(incoming)
            ? undefined
            : new URL(incoming.url).pathname === "/moved"
              ? Response.redirect("/", 302)
              : new Response("here"),
        websocket: {
          message: () => undefined,
          open: (socket) => { socket.send("live"); },
        },
      });
      // Bun takes none of the last three for a socket file.
      for (const unix of [undefined, "", null, false]) {
        const answer = await fetch(server.url, { unix });
        expect(await answer.text()).toBe("here");
      }
      const toHost = net.connect({
        host: "127.0.0.1", path: "", port: server.port,
      });
      await new Promise((resolve, reject) => {
        toHost.once("connect", resolve).once("error", reject);
      });
      toHost.destroy();
      expect(await (await fetch(new URL("/moved", server.url))).text()).toBe("here");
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
      const socket = new WebSocket("ws://127.0.0.1:" + server.port);
      expect(socket).toBeInstanceOf(WebSocket);
      expect(
        await new Promise((resolve) => {
          socket.onmessage = ({ data }) => resolve(data);
        }),
      ).toBe("live");
      socket.close();
      const connection = await Bun.connect({
        hostname: "127.0.0.1", port: server.port, socket: { data() {} },
      });
      connection.end();
      using file = Bun.serve({
        unix: socketFile,
        fetch: (incoming) =>
          new URL(incoming.url).pathname === "/moved"
            ? Response.redirect("/", 302)
            : new Response("file"),
      });
      for (const path of ["/", "/moved"]) {
        const answer = await fetch("http://${OUTSIDE}" + path, {
          unix: socketFile,
        });
        expect(await answer.text()).toBe("file");
      }
      expect(await (await fetch("data:text/plain,inline")).text()).toBe("inline");
      const byCallback = promisify(dnsCallbacks.lookup);
      for (const { address } of [
        await lookup("localhost"),
        await byCallback("localhost"),
      ]) {
        expect(address).toMatch(/^(?:127\\.|::1)/u);
      }
    });
  `);

  expect(fixture.output).toContain("1 pass");
  expect(fixture.exitCode).toBe(0);
});

describe("a suite that reads live sources", () => {
  const LIVE_SUITE = `
    test("reads the source", async () => {
      await proxied(async (proxy) => {
        const response = await fetch("http://${OUTSIDE}/", { proxy });
        expect(await response.text()).toBe("stand-in");
      });
    });
  `;
  const smokeRunner = packageJson.ciGateTestRunners["test:smoke"];

  const runWithDeclaration = async (network: string) =>
    await withFixtureFiles(
      { "live.smoke.test.ts": LIVE_SUITE },
      async (paths) => {
        const outputs: Promise<{ output: string }>[] = [];
        const exitCode = await runTestBatches({
          batches: [paths],
          bunArguments: [],
          cwd: API_ROOT,
          gate: smokeRunner.gate,
          gateValue: smokeRunner.gateValue,
          network: apiTestNetwork(network),
          spawn: ({ cmd, cwd, env }) => {
            const child = Bun.spawn({
              cmd,
              cwd,
              env,
              stdin: "ignore",
              stderr: "pipe",
              stdout: "pipe",
            });
            outputs.push(finished(child));
            return child;
          },
        });
        const [run] = await Promise.all(outputs);
        return { exitCode, output: run?.output ?? "" };
      },
    );

  test("reaches them when its runner's entry says so", async () => {
    const run = await runWithDeclaration(smokeRunner.network);

    expect(run.output).toContain("1 pass");
    expect(run.exitCode).toBe(0);
  });

  test("is refused under the same gate without that entry", async () => {
    const run = await runWithDeclaration("test-services");

    expect(run.output).toMatch(refusalWhile("live.smoke.test.ts"));
    expect(run.exitCode).not.toBe(0);
  });

  test("is refused when only the environment asks for it", async () => {
    const run = await runFixtures(
      { "live.smoke.test.ts": LIVE_SUITE },
      {
        API_TEST_NETWORK: "live-sources",
        [smokeRunner.gate]: smokeRunner.gateValue,
      },
    );

    expect(run.output).toMatch(refusalWhile("live.smoke.test.ts"));
    expect(run.exitCode).not.toBe(0);
  });
});
