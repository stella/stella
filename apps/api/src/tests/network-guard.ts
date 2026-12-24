import { panic, TaggedError } from "better-result";
import { afterAll, beforeEach, onTestFinished } from "bun:test";
import dnsCallbacks from "node:dns";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { isIP, Socket } from "node:net";

import { testNetworkPolicy } from "./test-network-policy";

// A test-only preload (bunfig.toml `[test].preload`), loaded before anything
// that keeps a reference to `fetch`: API tests connect to this machine and to
// the services the test environment names, and to nothing else. `node:http`,
// `node:https`, `node:tls` and `node:http2` all connect through
// `Socket.prototype.connect`. A name lookup leaves the machine as well, and
// one that failed there would hide the connection behind it.

class TestConnectionRefusedError extends TaggedError(
  "TestConnectionRefusedError",
)<{ host: string; message: string; testFile: string }> {}

const policy = testNetworkPolicy(process.env);
const refused: TestConnectionRefusedError[] = [];

/** The refusal of a connection to `host`, or `null` when tests may open it. */
const refusalOf = (host: string): TestConnectionRefusedError | null => {
  if (policy.allows(host)) {
    return null;
  }
  // In a multi-file run `Bun.main` is the file whose tests are running.
  const testFile = Bun.main;
  const error = new TestConnectionRefusedError({
    host,
    message: `API test ${testFile} connects to ${host}. Tests reach this machine and the services the test environment names; answer the request with a stand-in, such as installTestFetch or a server on 127.0.0.1.`,
    testFile,
  });
  refused.push(error);
  return error;
};

// Code under test may handle a failed request, so the refusal also fails the
// test that caused it.
const failOnRefusedConnections = () => {
  const messages = refused.splice(0).map(({ message }) => message);
  if (messages.length > 0) {
    panic([...new Set(messages)].join("\n"));
  }
};
beforeEach(() => {
  onTestFinished(failOnRefusedConnections);
});
afterAll(failOnRefusedConnections);

const processFetch = globalThis.fetch;
type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/** The host a request connects to; `null` when it opens no connection. */
const requestHost = (input: FetchInput, init?: FetchInit): string | null => {
  // Bun sends a request with `unix` through that socket file.
  if (init !== undefined && "unix" in init && init.unix !== undefined) {
    return null;
  }
  const target = input instanceof Request ? input.url : String(input);
  const url = URL.parse(target);
  return url === null || url.hostname === "" ? null : url.hostname;
};

const guarded = {
  fetch: async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const host = requestHost(input, init);
    const refusal = host === null ? null : refusalOf(host);
    if (refusal !== null) {
      throw refusal;
    }
    return await processFetch(input, init);
  },
  preconnect: (...args: Parameters<typeof fetch.preconnect>): void => {
    const host = requestHost(args[0]);
    if (host === null || refusalOf(host) === null) {
      processFetch.preconnect(...args);
    }
  },
};
globalThis.fetch = Object.assign(guarded.fetch, {
  preconnect: guarded.preconnect,
});

type ConnectOptions = Readonly<Record<string, unknown>>;

type ConnectTarget =
  /** A socket file, or this machine by default. */
  | { type: "local" }
  | { type: "host"; host: string }
  /** The caller resolves the host, so what counts is the address it returns. */
  | {
      type: "resolved";
      host: string;
      listener: unknown;
      lookup: (...args: unknown[]) => unknown;
      options: ConnectOptions;
    };

const isFunction = (value: unknown): value is (...args: unknown[]) => unknown =>
  typeof value === "function";

const isRecord = (value: unknown): value is ConnectOptions =>
  typeof value === "object" && value !== null;

/** Reads every form `Socket.prototype.connect` accepts. */
const connectTarget = (args: readonly unknown[]): ConnectTarget => {
  const [first, second] = args;
  // `net.connect` and `http` pass their arguments on as one normalized list.
  if (Array.isArray(first)) {
    return connectTarget(first);
  }
  if (!isRecord(first)) {
    return typeof second === "string"
      ? { type: "host", host: second }
      : { type: "local" };
  }
  const { host, lookup, path } = first;
  if (typeof path === "string" || typeof host !== "string") {
    return { type: "local" };
  }
  return isFunction(lookup) && isIP(host) === 0
    ? { type: "resolved", host, listener: second, lookup, options: first }
    : { type: "host", host };
};

const resolvedAddresses = (answer: unknown): string[] =>
  (Array.isArray(answer) ? answer : [answer]).flatMap((entry: unknown) => {
    const address = isRecord(entry) ? entry["address"] : entry;
    return typeof address === "string" ? [address] : [];
  });

/** The caller's lookup, answering with a refusal for an address outside. */
const checkedLookup =
  (lookup: (...args: unknown[]) => unknown) =>
  (host: unknown, options: unknown, callback: unknown): unknown =>
    lookup(
      host,
      options,
      (error: unknown, answer: unknown, family: unknown) => {
        if (!isFunction(callback)) {
          return;
        }
        const refusal =
          error === null || error === undefined
            ? resolvedAddresses(answer)
                .map(refusalOf)
                .find((candidate) => candidate !== null)
            : undefined;
        callback(refusal ?? error, answer, family);
      },
    );

const nodeConnect: unknown = Reflect.get(Socket.prototype, "connect");
const processConnect = isFunction(nodeConnect)
  ? nodeConnect
  : panic("node:net sockets have no connect");
Reflect.set(
  Socket.prototype,
  "connect",
  function connect(this: Socket, ...args: unknown[]): unknown {
    const target = connectTarget(args);
    switch (target.type) {
      case "local":
        return Reflect.apply(processConnect, this, args);
      case "host": {
        const refusal = refusalOf(target.host);
        return refusal === null
          ? Reflect.apply(processConnect, this, args)
          : this.destroy(refusal);
      }
      case "resolved":
        return Reflect.apply(processConnect, this, [
          { ...target.options, lookup: checkedLookup(target.lookup) },
          target.listener,
        ]);
      default:
        target satisfies never;
        return panic("Unhandled connect target");
    }
  },
);

const NAME_QUERY = /^(?:lookup|resolve|reverse)/u;

/** Refuses the name queries of one `node:dns` object. */
const guardNameQueries = (owner: object): void => {
  for (const name of Object.getOwnPropertyNames(owner)) {
    const query: unknown = Reflect.get(owner, name);
    if (!NAME_QUERY.test(name) || !isFunction(query)) {
      continue;
    }
    Reflect.set(
      owner,
      name,
      function guardedQuery(this: unknown, ...args: unknown[]): unknown {
        const [host] = args;
        const refusal = typeof host === "string" ? refusalOf(host) : null;
        if (refusal === null) {
          return Reflect.apply(query, this, args);
        }
        const callback = args.at(-1);
        if (!isFunction(callback)) {
          return Promise.reject(refusal);
        }
        queueMicrotask(() => {
          callback(refusal);
        });
        return undefined;
      },
    );
  }
};
for (const owner of [
  dns,
  dns.Resolver.prototype,
  dnsCallbacks,
  dnsCallbacks.Resolver.prototype,
]) {
  guardNameQueries(owner);
}
// Named imports of a built-in module see the replacements from here on.
syncBuiltinESMExports();
