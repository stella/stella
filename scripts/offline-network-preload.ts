import { Result, TaggedError } from "better-result";
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import module, { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import url from "node:url";

import getTsrsExePath from "../node_modules/tsrs/lib/getExePath.js";
import { installOfflineCheckPreloadMarker } from "../packages/scripts/src/offline-check-startup";

// The preload is confined to verification: refresh commands retain their transport.
class OfflineCheckNetworkError extends TaggedError("OfflineCheckNetworkError")<{
  message: string;
}> {}

// A declaration is constructable, so calls and constructors throw the same error.
const checkName = Bun.main || "unknown check";

installOfflineCheckPreloadMarker();

function disabledNetwork(): never {
  process.exitCode = 1;
  throw new OfflineCheckNetworkError({
    message: `network disabled in offline check: ${checkName}`,
  });
}

const denyTransport = (target: object, key: string) => {
  Object.defineProperty(target, key, {
    configurable: false,
    writable: false,
    value: disabledNetwork,
  });
};

const denyDns = (target: object) => {
  for (const key of Object.getOwnPropertyNames(target)) {
    if (/^(?:lookup|resolve|reverse|prefetch)/u.test(key)) {
      denyTransport(target, key);
    }
  }
};

if (process.argv.includes("--check")) {
  denyTransport(globalThis, "fetch");
  for (const key of ["WebSocket", "XMLHttpRequest", "EventSource"]) {
    if (key in globalThis) {
      denyTransport(globalThis, key);
    }
  }
  for (const target of [http, https]) {
    denyTransport(target.Agent.prototype, "createConnection");
    denyTransport(target.globalAgent, "createConnection");
    for (const key of ["request", "get", "Agent"]) {
      denyTransport(target, key);
    }
  }
  denyTransport(http, "ClientRequest");
  // Bun also exposes the browser WebSocket constructor through node:http.
  if ("WebSocket" in http) {
    denyTransport(http, "WebSocket");
  }
  denyTransport(net.Socket.prototype, "connect");
  for (const key of ["connect", "createConnection"]) {
    denyTransport(net, key);
  }
  denyTransport(tls, "connect");
  denyTransport(tls, "TLSSocket");
  denyTransport(http2, "connect");
  for (const key of ["connect", "send"]) {
    denyTransport(dgram.Socket.prototype, key);
  }
  denyTransport(dgram, "createSocket");
  for (const target of [dns, dnsPromises]) {
    denyDns(target);
    denyDns(target.Resolver.prototype);
    denyTransport(target, "Resolver");
  }
  denyTransport(Bun, "connect");
  denyTransport(Bun, "udpSocket");
  let cachedTsrsBinary: string | null | undefined;
  const resolveAllowedTsrsBinary = (): string | null => {
    if (cachedTsrsBinary !== undefined) {
      return cachedTsrsBinary;
    }
    const resolved = Result.try(() =>
      getTsrsExePath({ fs, module, path, url }),
    );
    cachedTsrsBinary = Result.isOk(resolved) ? resolved.value : null;
    return cachedTsrsBinary;
  };
  const isStringArray = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const isAllowedTsrsArgv = (argv: unknown): argv is string[] => {
    const allowed = resolveAllowedTsrsBinary();
    return (
      allowed !== null &&
      isStringArray(argv) &&
      argv.at(0) === allowed &&
      argv.at(1) === "--api"
    );
  };
  const extractSpawnArgv = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input;
    }
    if (typeof input === "object" && input !== null && "cmd" in input) {
      return input.cmd;
    }
    return undefined;
  };
  const rawBunSpawn = Bun.spawn.bind(Bun);
  // Allow only the local tsrs compiler binary in `--api` mode so offline checks
  // using the TypeScript 7 compiler API can run while every other spawn fails.
  // Bun's node:child_process.spawn delegates to Bun.spawn, so both are guarded.
  Object.defineProperty(Bun, "spawn", {
    configurable: false,
    writable: false,
    value: (
      first: Parameters<typeof Bun.spawn>[0],
      second?: Parameters<typeof Bun.spawn>[1],
    ) => {
      if (!isAllowedTsrsArgv(extractSpawnArgv(first))) {
        disabledNetwork();
      }
      return second === undefined
        ? rawBunSpawn(first)
        : rawBunSpawn(first, second);
    },
  });
  for (const key of ["spawnSync", "$"]) {
    denyTransport(Bun, key);
  }
  const rawSpawn = childProcess.spawn.bind(childProcess);
  for (const key of [
    "exec",
    "execFile",
    "execFileSync",
    "execSync",
    "fork",
    "spawnSync",
  ]) {
    denyTransport(childProcess, key);
  }
  Object.defineProperty(childProcess, "spawn", {
    configurable: false,
    writable: false,
    value: (
      command: string,
      args?: readonly string[],
      options?: Parameters<typeof childProcess.spawn>[2],
    ) => {
      const allowed = resolveAllowedTsrsBinary();
      if (
        allowed === null ||
        command !== allowed ||
        !isStringArray(args) ||
        args.at(0) !== "--api"
      ) {
        disabledNetwork();
      }
      return options === undefined
        ? rawSpawn(allowed, args)
        : rawSpawn(allowed, args, options);
    },
  });
  denyDns(Bun.dns);
  syncBuiltinESMExports();
}
