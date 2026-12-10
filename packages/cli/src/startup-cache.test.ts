import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import { respondToCompatibilityDiscovery } from "../tests/compatibility-discovery.js";
import { respondToMcpLifecycle } from "../tests/mcp-test-lifecycle.js";
import { writeCredentialFile } from "./auth/credential-store.js";
import { readCapabilityCatalog } from "./capability-catalog-data.js";
import {
  MCP_CAPABILITY_CATALOG,
  MCP_CAPABILITY_EXECUTORS,
} from "./generated/mcp-contract.js";
import registry from "./generated/registry-snapshot.json";
import {
  CACHE_SCHEMA_VERSION,
  cachePathFor,
  readCacheFile,
  writeCacheFile,
} from "./registry-cache.js";
import { sha256Hex } from "./sha256.js";

const catalogText = JSON.stringify(readCapabilityCatalog());

// timeout: two CLI subprocesses each have a bounded 10-second startup deadline.
// Exercise the real shell twice: an in-memory cache cannot satisfy this test.
test("separate invocations reuse registry and token caches while tracing only durations", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "stella-startup-cache-"),
  );
  const configHome = path.join(directory, "config");
  const requests = { registry: 0, call: 0, unexpected: 0 };
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const discovery = respondToCompatibilityDiscovery(request);
      if (discovery !== null) {
        return discovery;
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      const body = v.parse(
        v.object({
          id: v.exactOptional(v.union([v.number(), v.string()])),
          method: v.string(),
        }),
        await request.json(),
      );
      const lifecycle = respondToMcpLifecycle(body);
      if (lifecycle !== null) {
        return lifecycle;
      }
      switch (body.method) {
        case "tools/list":
          requests.registry += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: registry },
          });
        case "tools/call":
          requests.call += 1;
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ matters: [], nextCursor: null }),
                },
              ],
            },
          });
        default:
          requests.unexpected += 1;
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const now = Date.now();
    const secret = "synthetic-private-access-token";
    await writeCredentialFile(path.join(configHome, "stella"), {
      version: 1,
      defaultOrgByServer: { [server.url.origin]: "organization" },
      credentials: [
        {
          serverUrl: server.url.origin,
          orgId: "organization",
          clientId: "client",
          accessToken: secret,
          refreshToken: "synthetic-private-refresh-token",
          scope: "",
          tokenType: "Bearer",
          expiresAt: now + 3_600_000,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const outputs: string[] = [];
    for (let invocation = 0; invocation < 2; invocation += 1) {
      const child = Bun.spawn(
        [
          process.execPath,
          fileURLToPath(new URL("cli.ts", import.meta.url)),
          "matter",
          "list",
          "--json",
        ],
        {
          env: {
            ...process.env,
            STELLA_API_KEY: "",
            STELLA_SERVER_URL: server.url.origin,
            STELLA_TIMING: "1",
            XDG_CONFIG_HOME: configHome,
            XDG_CACHE_HOME: path.join(directory, "cache"),
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10_000,
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      outputs.push(stdout);
      expect(JSON.parse(stdout)).toEqual({ matters: [], nextCursor: null });
      const phases = [
        ...stderr.matchAll(/^stella timing (\S+) \d+\.\d+ms$/gmu),
      ].map((match) => match.at(1));
      expect(phases).toEqual([
        "process-start-to-main",
        "token-load-refresh",
        "registry-load-refresh",
        "api-call",
        "output",
      ]);
      expect(stderr).not.toContain(secret);
      expect(stderr).not.toContain("synthetic-private-refresh-token");
    }
    expect(outputs.at(0)).toBe(outputs.at(1));
    expect(requests).toEqual({ registry: 1, call: 2, unexpected: 0 });
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

// timeout: two independent CLI processes have bounded ten-second startup deadlines.
test.each([
  "missing-scope",
  "feature-disabled",
  "protocol-incompatible",
] as const)(
  "opaque callers report %s from authenticated registry evidence",
  async (cause) => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "stella-scope-cache-"),
    );
    const configHome = path.join(directory, "config");
    let registryRequests = 0;
    let toolCalls = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const discovery = respondToCompatibilityDiscovery(request);
        if (discovery !== null) {
          return discovery;
        }
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const body = v.parse(
          v.object({
            id: v.exactOptional(v.union([v.number(), v.string()])),
            method: v.string(),
          }),
          await request.json(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        if (body.method === "tools/list") {
          registryRequests += 1;
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                tools: registry.filter(
                  (tool) =>
                    tool.name !==
                    (cause === "missing-scope"
                      ? "list_matters"
                      : "list_time_entries"),
                ),
                ...(cause === "feature-disabled"
                  ? {
                      _meta: {
                        featureAccess: {
                          tools: [],
                          capabilities: [],
                          disabled: {
                            tools: ["list_time_entries"],
                            capabilities: [],
                          },
                        },
                      },
                    }
                  : {}),
              },
            },
            {
              headers: {
                "x-stella-api-contract-version":
                  cause === "protocol-incompatible" ? "999" : "3",
                "x-stella-scopes":
                  cause === "missing-scope"
                    ? "openid stella:search"
                    : "openid stella:read",
                ...(cause === "missing-scope"
                  ? { "x-stella-scope-omitted-tools": "list_matters" }
                  : {}),
              },
            },
          );
        }
        toolCalls += 1;
        return new Response(null, { status: 500 });
      },
    });
    try {
      const now = Date.now();
      await writeCredentialFile(path.join(configHome, "stella"), {
        version: 1,
        defaultOrgByServer: { [server.url.origin]: "organization" },
        credentials: [
          {
            serverUrl: server.url.origin,
            orgId: "organization",
            clientId: "client",
            accessToken: "opaque-private-token",
            scope: "stella:read",
            tokenType: "Bearer",
            expiresAt: now + 3_600_000,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
      for (
        let invocation = 0;
        invocation < (cause === "protocol-incompatible" ? 1 : 2);
        invocation += 1
      ) {
        const child = Bun.spawn(
          [
            process.execPath,
            fileURLToPath(new URL("cli.ts", import.meta.url)),
            cause === "feature-disabled" ? "time-entry" : "matter",
            "list",
            "--json",
          ],
          {
            env: {
              ...process.env,
              STELLA_API_KEY: "",
              STELLA_SERVER_URL: server.url.origin,
              XDG_CONFIG_HOME: configHome,
              XDG_CACHE_HOME: path.join(directory, "cache"),
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 10_000,
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        const exitCodes = {
          "missing-scope": 3,
          "feature-disabled": 5,
          "protocol-incompatible": 4,
        };
        expect({ exitCode, stdout }).toEqual({
          exitCode: exitCodes[cause],
          stdout: "",
        });
        switch (cause) {
          case "missing-scope":
            expect(stderr).toContain("Missing scope stella:read.");
            expect(stderr).toContain(
              `stella auth login --scopes stella:search,stella:read --server ${server.url.origin}`,
            );
            expect(stderr).not.toContain("not enabled for this organization");
            break;
          case "feature-disabled":
            expect(stderr).toContain(
              "Command 'time-entry list' is not enabled for this organization (feature: time-billing).",
            );
            expect(stderr).not.toContain("Missing scope");
            expect(stderr).not.toContain("stella auth login");
            break;
          case "protocol-incompatible":
            expect(stderr).toContain(
              "Server API protocol 999 is incompatible; this CLI supports 3.",
            );
            expect(stderr).not.toContain("Missing scope");
            expect(stderr).not.toContain("not enabled for this organization");
            expect(stderr).not.toContain("stella auth login");
            break;
          default:
            cause satisfies never;
        }
        expect(stderr).not.toContain("unknown to this server");
        if (cause !== "protocol-incompatible") {
          expect(stderr).not.toContain("protocol is incompatible");
        }
        expect(stderr).not.toContain("opaque-private-token");
      }
      expect(registryRequests).toBe(1);
      expect(toolCalls).toBe(0);
    } finally {
      await server.stop(true);
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);

// timeout: four CLI subprocesses each have a bounded ten-second startup deadline.
test("server grants override JWT claims in native and advanced capability execution across cached invocations", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "stella-server-grants-"),
  );
  const configHome = path.join(directory, "config");
  let registryRequests = 0;
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  let catalogReads = 0;
  const catalogDigests: (string | null)[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const discovery = respondToCompatibilityDiscovery(request);
      if (discovery !== null) {
        return discovery;
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405 });
      }
      const body = v.parse(
        v.object({
          id: v.exactOptional(v.union([v.number(), v.string()])),
          method: v.string(),
          params: v.exactOptional(v.unknown()),
        }),
        await request.json(),
      );
      const lifecycle = respondToMcpLifecycle(body);
      if (lifecycle !== null) {
        return lifecycle;
      }
      if (body.method === "tools/list") {
        registryRequests += 1;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: registry,
              _meta: { capabilityCatalog: { digest: sha256Hex(catalogText) } },
            },
          },
          {
            headers: {
              "x-stella-scopes": "stella:read stella:admin_read",
              "x-stella-api-contract-version": "3",
            },
          },
        );
      }
      if (body.method === "resources/read") {
        catalogReads += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            contents: [
              { uri: MCP_CAPABILITY_CATALOG.resourceUri, text: catalogText },
            ],
          },
        });
      }
      if (body.method === "tools/call" && body.params !== undefined) {
        catalogDigests.push(
          request.headers.get(MCP_CAPABILITY_CATALOG.digestHeader),
        );
        calls.push(
          v.parse(
            v.object({
              name: v.string(),
              arguments: v.record(v.string(), v.unknown()),
            }),
            body.params,
          ),
        );
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ items: [], nextCursor: null }),
              },
            ],
          },
        });
      }
      return new Response(null, { status: 500 });
    },
  });
  try {
    const now = Date.now();
    const payload = Buffer.from(
      JSON.stringify({
        sub: "synthetic-account",
        org_id: "organization",
        scope: "stella:search",
        exp: Math.floor(now / 1000) + 3600,
      }),
    ).toString("base64url");
    const token = `e30.${payload}.synthetic-signature`;
    await writeCredentialFile(path.join(configHome, "stella"), {
      version: 1,
      defaultOrgByServer: { [server.url.origin]: "organization" },
      credentials: [
        {
          serverUrl: server.url.origin,
          orgId: "organization",
          clientId: "client",
          accessToken: token,
          scope: "stella:search",
          tokenType: "Bearer",
          expiresAt: now + 3_600_000,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    for (let invocation = 0; invocation < 2; invocation += 1) {
      for (const argv of [
        ["matter", "list"],
        ["capability", "audit-logs", "list"],
      ]) {
        const child = Bun.spawn(
          [
            process.execPath,
            fileURLToPath(new URL("cli.ts", import.meta.url)),
            ...argv,
            "--json",
          ],
          {
            env: {
              ...process.env,
              STELLA_API_KEY: "",
              STELLA_SERVER_URL: server.url.origin,
              XDG_CONFIG_HOME: configHome,
              XDG_CACHE_HOME: path.join(directory, "cache"),
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 10_000,
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        expect(JSON.parse(stdout)).toEqual({ items: [], nextCursor: null });
      }
    }
    expect(calls).toEqual([
      { name: "list_matters", arguments: {} },
      {
        name: MCP_CAPABILITY_EXECUTORS.read,
        arguments: { capability: "audit-logs.list", input: {} },
      },
      { name: "list_matters", arguments: {} },
      {
        name: MCP_CAPABILITY_EXECUTORS.read,
        arguments: { capability: "audit-logs.list", input: {} },
      },
    ]);
    expect(registryRequests).toBe(1);
    // Read once, then built from the cached catalog; only capability calls
    // carry its digest.
    expect(catalogReads).toBe(1);
    expect(catalogDigests).toEqual([
      null,
      sha256Hex(catalogText),
      null,
      sha256Hex(catalogText),
    ]);
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}, 45_000);

// timeout: two CLI subprocesses each have a bounded 10-second deadline.
// POSIX permissions are the failure boundary; root and Windows cannot model it.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "successful registry evidence overrides an unwritable stale minimum-version cache",
  async () => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "stella-version-cache-"),
    );
    const configHome = path.join(directory, "config");
    const cacheHome = path.join(directory, "cache");
    let registryRequests = 0;
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const discovery = respondToCompatibilityDiscovery(request);
        if (discovery !== null) {
          return discovery;
        }
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const body = v.parse(
          v.object({
            id: v.exactOptional(v.union([v.number(), v.string()])),
            method: v.string(),
          }),
          await request.json(),
        );
        const lifecycle = respondToMcpLifecycle(body);
        if (lifecycle !== null) {
          return lifecycle;
        }
        switch (body.method) {
          case "tools/list":
            registryRequests += 1;
            return Response.json(
              { jsonrpc: "2.0", id: body.id, result: { tools: registry } },
              { headers: { "x-stella-cli-minimum": "1.0.0" } },
            );
          case "tools/call":
            calls += 1;
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ matters: [], nextCursor: null }),
                  },
                ],
              },
            });
          default:
            return new Response(null, { status: 404 });
        }
      },
    });
    const filePath = cachePathFor(server.url.origin, {
      XDG_CACHE_HOME: cacheHome,
    });
    try {
      const now = Date.now();
      await writeCredentialFile(path.join(configHome, "stella"), {
        version: 1,
        defaultOrgByServer: { [server.url.origin]: "organization" },
        credentials: [
          {
            serverUrl: server.url.origin,
            orgId: "organization",
            clientId: "client",
            accessToken: "synthetic-token",
            scope: "",
            tokenType: "Bearer",
            expiresAt: now + 3_600_000,
            createdAt: now,
            updatedAt: now,
          },
        ],
      });
      await writeCacheFile(filePath, {
        version: CACHE_SCHEMA_VERSION,
        serverOrigin: server.url.origin,
        fetchedAt: new Date(now).toISOString(),
        ttlSeconds: 86_400,
        cliMinimum: "999.0.0",
      });
      await chmod(filePath, 0o400);
      for (let invocation = 0; invocation < 2; invocation += 1) {
        const child = Bun.spawn(
          [
            process.execPath,
            fileURLToPath(new URL("cli.ts", import.meta.url)),
            "matter",
            "list",
            "--json",
          ],
          {
            env: {
              ...process.env,
              STELLA_API_KEY: "",
              STELLA_SERVER_URL: server.url.origin,
              XDG_CONFIG_HOME: configHome,
              XDG_CACHE_HOME: cacheHome,
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 10_000,
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exitCode).toBe(0);
        expect(JSON.parse(stdout)).toEqual({ matters: [], nextCursor: null });
        expect(stderr).toContain(
          "Registry cache could not be saved; a later command may fetch it again.",
        );
        expect(stderr).toContain(
          "Compatibility cache could not be saved; a later command checks the server again.",
        );
        expect(stderr).not.toContain("999.0.0");
      }
      const read = await readCacheFile(filePath);
      expect(read.status === "ok" ? read.file.cliMinimum : undefined).toBe(
        "999.0.0",
      );
      expect(registryRequests).toBe(1);
      expect(calls).toBe(2);
    } finally {
      await server.stop(true);
      await chmod(filePath, 0o600);
      await rm(directory, { recursive: true, force: true });
    }
  },
  30_000,
);
