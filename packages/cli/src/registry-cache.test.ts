import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  CACHE_SCHEMA_VERSION,
  cacheDir,
  cachePathFor,
  capabilityCatalogDir,
  computeDelta,
  DEFAULT_TTL_SECONDS,
  isCacheStale,
  isDeltaEmpty,
  originHash,
  readCacheFile,
  readCapabilityCatalogFile,
  type RegistryCacheFile,
  writeCacheFile,
  writeCapabilityCatalogFile,
} from "./registry-cache.js";
import type { RegistryToolListing } from "./route-types.js";
import { sha256Hex } from "./sha256.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

const listing = (
  name: string,
  properties: Record<string, unknown> = {},
): RegistryToolListing => ({
  name,
  description: "d",
  inputSchema: { type: "object", properties },
});

const cacheFile = (
  over: Partial<RegistryCacheFile> = {},
): RegistryCacheFile => ({
  version: CACHE_SCHEMA_VERSION,
  serverOrigin: "https://api.example.com",
  fetchedAt: new Date().toISOString(),
  ttlSeconds: DEFAULT_TTL_SECONDS,
  ...over,
});

describe("cache paths (S5.3/S5.5 rule 5)", () => {
  test("XDG_CACHE_HOME wins and the file is one-per-origin", () => {
    const dir = cacheDir({ XDG_CACHE_HOME: "/x/cache", HOME: "/home/u" });
    expect(dir).toBe("/x/cache/stella/registry");
    const p = cachePathFor("https://a.example", {
      XDG_CACHE_HOME: "/x/cache",
    });
    expect(p).toBe(
      `/x/cache/stella/registry/${originHash("https://a.example")}.json`,
    );
  });

  test("falls back to ~/.cache when XDG_CACHE_HOME is unset", () => {
    expect(cacheDir({ HOME: "/home/u" })).toBe(
      "/home/u/.cache/stella/registry",
    );
  });

  test("distinct origins hash to distinct files (no cross-origin merge)", () => {
    expect(originHash("https://a.example")).not.toBe(
      originHash("https://b.example"),
    );
  });
});

describe("readCacheFile / writeCacheFile roundtrip", () => {
  test("writes then reads back an equivalent file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = cachePathFor("https://api.example.com", {
      XDG_CACHE_HOME: dir,
    });
    const file = cacheFile();
    await writeCacheFile(filePath, file);
    const read = await readCacheFile(filePath);
    expect(read).toEqual({ status: "ok", file });
  });

  test("writer serializes exactly deployment and version metadata", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "metadata.json");
    const metadata = cacheFile({
      featureOmittedTools: ["search_decisions"],
      featureOmittedCapabilities: ["usage.entitlement.get"],
      lastNudgedVersion: "0.2.0",
    });
    const callerData = {
      ...metadata,
      token: "caller-a",
      credentialFingerprint:
        "1bb2f624760cce059070bbf91a6c734f27fcd97f6c19e202dbbaa3eece237347",
      arbitraryCredentialTransform:
        "G7L2JHYMzgWQcLv5GmxzTyf82X9sGeIC27qj7s4jc0c=",
      listings: [listing("caller_tool")],
      delta: { added: ["caller_tool"], removed: [], changed: [] },
      toolsListHash: "caller-hash",
      grantedScopes: ["stella:read"],
      scopeOmittedTools: ["save_document"],
      featureAccess: { tools: ["caller_tool"], capabilities: [] },
    };
    await writeCacheFile(filePath, callerData);
    expect(JSON.parse(await Bun.file(filePath).text())).toEqual(metadata);
  });

  test("preserves the lastNudgedVersion anti-nag key across a roundtrip", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "n.json");
    await writeCacheFile(filePath, cacheFile({ lastNudgedVersion: "0.2.0" }));
    const read = await readCacheFile(filePath);
    expect(read.status === "ok" ? read.file.lastNudgedVersion : undefined).toBe(
      "0.2.0",
    );
  });

  test("preserves only deployment omission evidence across a roundtrip", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "scopes.json");
    await writeCacheFile(
      filePath,
      cacheFile({
        featureOmittedTools: ["search_decisions"],
        featureOmittedCapabilities: ["usage.entitlement.get"],
      }),
    );
    const read = await readCacheFile(filePath);
    expect(read.status).toBe("ok");
    const file = read.status === "ok" ? read.file : undefined;
    expect(file).not.toHaveProperty("grantedScopes");
    expect(file).not.toHaveProperty("scopeOmittedTools");
    expect(file?.featureOmittedTools).toEqual(["search_decisions"]);
    expect(file?.featureOmittedCapabilities).toEqual(["usage.entitlement.get"]);
  });

  test("a malformed omission attestation drops the whole file (fail closed)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "omitted.json");
    await Bun.write(
      filePath,
      JSON.stringify({ ...cacheFile(), featureOmittedTools: [1] }),
    );
    expect(await readCacheFile(filePath)).toEqual({ status: "unavailable" });
  });

  test("a missing file reads as unavailable", async () => {
    const read = await readCacheFile("/nonexistent/stella/cache.json");
    expect(read).toEqual({ status: "unavailable" });
  });

  test("a wrong-version file reads as unavailable (invalidated)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "v.json");
    await writeCacheFile(filePath, cacheFile({ version: 99 }));
    expect(await readCacheFile(filePath)).toEqual({ status: "unavailable" });
  });

  test("caller listing data never participates in a metadata cache read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-cache-"));
    tempDirs.push(dir);
    const filePath = path.join(dir, "t.json");
    await Bun.write(
      filePath,
      JSON.stringify({
        ...cacheFile(),
        listings: [{ name: "x" /* missing inputSchema */ }],
      }),
    );
    const read = await readCacheFile(filePath);
    expect(read.status === "ok" ? read.file : undefined).not.toHaveProperty(
      "listings",
    );
  });
});

describe("isCacheStale (TTL)", () => {
  test("fresh within TTL, stale past it", () => {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const fresh = cacheFile({
      fetchedAt: new Date(now - 1000).toISOString(),
      ttlSeconds: 100,
    });
    expect(isCacheStale(fresh, now)).toBe(false);
    const stale = cacheFile({
      fetchedAt: new Date(now - 200_000).toISOString(),
      ttlSeconds: 100,
    });
    expect(isCacheStale(stale, now)).toBe(true);
  });

  test("an unparseable fetchedAt is treated as stale", () => {
    expect(
      isCacheStale(cacheFile({ fetchedAt: "not-a-date" }), Date.now()),
    ).toBe(true);
  });
});

describe("computeDelta / isDeltaEmpty (S5.3)", () => {
  test("identical registries produce an empty delta", () => {
    const baked = [listing("a"), listing("b")];
    const delta = computeDelta({
      baked,
      fetched: [listing("a"), listing("b")],
      omittedTools: [],
    });
    expect(isDeltaEmpty(delta)).toBe(true);
  });

  test("added, removed, and schema-changed tools are detected", () => {
    const baked = [listing("a", { x: { type: "string" } }), listing("gone")];
    const fetched = [
      listing("a", { x: { type: "integer" } }), // schema changed
      listing("added_tool"),
    ];
    const delta = computeDelta({ baked, fetched, omittedTools: [] });
    expect(delta.added).toEqual(["added_tool"]);
    expect(delta.removed).toEqual(["gone"]);
    expect(delta.changed).toEqual(["a"]);
    expect(isDeltaEmpty(delta)).toBe(false);
  });

  test("a server-attested omission is not a removal", () => {
    // The projection a feature-gated deployment serves: the tool is absent from
    // tools/list, and the response says why. Counting it as removed would leave
    // a delta that no later refresh can reconcile.
    const baked = [listing("a"), listing("gated"), listing("unscoped")];
    const delta = computeDelta({
      baked,
      fetched: [listing("a")],
      omittedTools: ["gated", "unscoped"],
    });
    expect(delta).toEqual({ added: [], removed: [], changed: [] });
    expect(isDeltaEmpty(delta)).toBe(true);
  });

  test("an unattested absence is still a removal", () => {
    const delta = computeDelta({
      baked: [listing("a"), listing("gone")],
      fetched: [listing("a")],
      omittedTools: ["other_tool"],
    });
    expect(delta.removed).toEqual(["gone"]);
  });

  test("key re-ordering in a schema is not a change", () => {
    const baked = [
      {
        name: "a",
        description: "d",
        inputSchema: {
          type: "object",
          properties: { x: { type: "string" }, y: { type: "integer" } },
        },
      },
    ];
    const fetched = [
      {
        name: "a",
        description: "different",
        inputSchema: {
          type: "object",
          properties: { y: { type: "integer" }, x: { type: "string" } },
        },
      },
    ];
    expect(
      isDeltaEmpty(computeDelta({ baked, fetched, omittedTools: [] })),
    ).toBe(true);
  });
});

describe("capability catalog files", () => {
  const tempEnv = async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stella-catalog-cache-"));
    tempDirs.push(dir);
    return { XDG_CACHE_HOME: dir };
  };
  const text = (index: number) => JSON.stringify([{ id: `x.${index}` }]);
  const fileName = (index: number) => `${sha256Hex(text(index))}.json`;

  test("pruning keeps the catalogs used most recently, not the newest written", async () => {
    const env = await tempEnv();
    const directory = capabilityCatalogDir(env);
    // Eight catalogs, the first written longest ago.
    for (let index = 0; index < 8; index += 1) {
      await writeCapabilityCatalogFile(text(index), env);
      const written = new Date(Date.UTC(2026, 0, 1, 0, index));
      await utimes(path.join(directory, fileName(index)), written, written);
    }
    // Reading the oldest marks it used; the ninth write prunes the next oldest.
    expect(await readCapabilityCatalogFile(sha256Hex(text(0)), env)).toBe(
      text(0),
    );
    await writeCapabilityCatalogFile(text(8), env);
    const kept = await readdir(directory);
    expect(kept).toHaveLength(8);
    expect(kept).toContain(fileName(0));
    expect(kept).toContain(fileName(8));
    expect(kept).not.toContain(fileName(1));
  });
});
