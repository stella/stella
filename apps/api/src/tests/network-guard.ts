import { panic, TaggedError } from "better-result";
import { afterAll, beforeEach, onTestFinished } from "bun:test";
import dnsCallbacks from "node:dns";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { isIP, Socket } from "node:net";

import { apiTestNetwork, testNetworkPolicy } from "./test-network-policy";

// A test-only preload (bunfig.toml `[test].preload`), loaded before anything
// that keeps a reference to `fetch`: API tests connect to this machine and to
// the services the test environment names, and to nothing else. `node:http`,
// `node:https`, `node:tls` and `node:http2` all connect through
// `Socket.prototype.connect`. A name lookup leaves the machine as well, and
// one that failed there would hide the connection behind it. Only names under a
// reserved ending are known here not to be found, and answered so. What looks a
// name up itself before it connects then reports a missing stand-in for such a
// host as a name not found, and the guard does not fail the test:
// `lib/safe-outbound-fetch.ts`, and `fetchClientMetadataResource` of
// `@better-auth/cimd`.
//
// Not covered: Bun's own SQL, Redis and S3 clients, which connect natively, a
// proxy the environment names, a redirect over a host outside that ends on this
// machine, worker threads, where Bun runs no preload, and what API code does
// not use (`Bun.fetch`, `Bun.dns`, UDP sockets) or starts as a process of its
// own.

/** Set by `buildApiTestCommand` from the runner's `ciGateTestRunners` entry. */
declare const API_TEST_NETWORK: string | undefined;

const ADVICE = [
  "API tests connect to this machine and to the services of the test run.",
  "Answer the request with a stand-in, such as installTestFetch or a server on 127.0.0.1.",
  "If the run starts this service, name its variable in TEST_SERVICE_VARIABLES (apps/api/src/tests/test-network-policy.ts).",
  'If the suite reads a live source on purpose, run it through a runner whose ciGateTestRunners entry (apps/api/package.json) says "network": "live-sources".',
].join("\n");

class TestConnectionRefusedError extends TaggedError(
  "TestConnectionRefusedError",
)<{ message: string }> {}

const policy = testNetworkPolicy(
  process.env,
  typeof API_TEST_NETWORK === "string"
    ? apiTestNetwork(API_TEST_NETWORK)
    : "test-services",
);
const refusedReports = new Set<string>();

/**
 * Takes the outcome of a `Reflect.set`: the replacement has to be what
 * everybody finds. The caller sets it itself, because no check of what starts
 * a program can follow `Bun` or `globalThis` into a function.
 */
const replaced = (name: string, done: boolean): void => {
  if (!done) {
    panic(`The network guard could not replace ${name}`);
  }
};

/** Where a connection was opened; the engine writes `stack` when it is read. */
type CallSite = { stack?: string };

const callSite = (): CallSite => {
  const site: CallSite = {};
  Error.captureStackTrace(site);
  return site;
};

/** The frames of the code that connects, without the guard's own. */
const callerFrames = ({ stack = "" }: CallSite): string =>
  stack
    .split("\n")
    .filter(
      (line) =>
        line.trimStart().startsWith("at ") && !line.includes(import.meta.path),
    )
    .join("\n");

/** The refusal of a connection to `host`, or `null` when tests may open it. */
const refusalOf = (
  host: string,
  openedAt?: CallSite,
): TestConnectionRefusedError | null => {
  if (policy.allows(host)) {
    return null;
  }
  // In a multi-file run `Bun.main` is the file that is running. The code that
  // connects may be another's, such as a timer an earlier file left: only the
  // frames tell.
  const refused = `Connection to ${host} refused while ${Bun.main} was running`;
  refusedReports.add(`${refused}\n${callerFrames(openedAt ?? callSite())}`);
  return new TestConnectionRefusedError({ message: `${refused}.\n${ADVICE}` });
};

// Code under test may handle a failed request, so the refusal also fails a
// test: the one it happened in, or else the next one to start.
const failOnRefusedConnections = (when: string) => {
  const reports = [...refusedReports];
  refusedReports.clear();
  if (reports.length > 0) {
    panic([`${when}:`, ...reports, ADVICE].join("\n"));
  }
};
beforeEach(() => {
  onTestFinished(() => {
    failOnRefusedConnections("During this test");
  });
  // Import time and file hooks, those of the file before included.
  failOnRefusedConnections("Before this test started");
});
afterAll(() => {
  failOnRefusedConnections("After the last test");
});

type ConnectOptions = Readonly<Record<string, unknown>>;

const isRecord = (value: unknown): value is ConnectOptions =>
  typeof value === "object" && value !== null;

const processFetch = globalThis.fetch;
type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

/** The URL of a request; `null` when it opens no connection. */
const requestUrl = (input: FetchInput): URL | null => {
  const url = URL.parse(input instanceof Request ? input.url : String(input));
  return url === null || url.hostname === "" ? null : url;
};

/** Bun connects through the socket file an option names, unless it is empty. */
const isSocketFile = (option: unknown): boolean =>
  typeof option === "string" && option !== "";

const usesSocketFile = (init: FetchInit): boolean =>
  init !== undefined && "unix" in init && isSocketFile(init.unix);

/** The `proxy` of a request or WebSocket, which it connects to instead. */
const proxyUrl = (options: unknown): URL | null => {
  const proxy = isRecord(options) ? options["proxy"] : undefined;
  const address =
    isRecord(proxy) && !(proxy instanceof URL) ? proxy["url"] : proxy;
  return typeof address === "string" || address instanceof URL
    ? requestUrl(address)
    : null;
};

/** The refusal of the first of `urls` that tests may not open. */
const refusalOfUrls = (
  urls: readonly (URL | null)[],
  openedAt?: CallSite,
): TestConnectionRefusedError | null => {
  for (const url of urls) {
    const refusal = url === null ? null : refusalOf(url.hostname, openedAt);
    if (refusal !== null) {
      return refusal;
    }
  }
  return null;
};

const guarded = {
  fetch: async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const url = requestUrl(input);
    const throughFile = usesSocketFile(init);
    const refusal = refusalOfUrls([throughFile ? null : url, proxyUrl(init)]);
    if (refusal !== null) {
      throw refusal;
    }
    const openedAt = callSite();
    const response = await processFetch(input, init);
    // Bun follows redirects itself, and only the answer tells where they led:
    // that request has gone out, and one nobody answers stays unseen.
    const answeredBy = response.redirected ? requestUrl(response.url) : null;
    // Within the origin it asked for, a request stays on its socket file.
    const redirectRefusal =
      throughFile && answeredBy?.origin === url?.origin
        ? null
        : refusalOfUrls([answeredBy], openedAt);
    if (redirectRefusal !== null) {
      throw redirectRefusal;
    }
    return response;
  },
  preconnect: (...args: Parameters<typeof fetch.preconnect>): void => {
    if (refusalOfUrls([requestUrl(args[0])]) === null) {
      processFetch.preconnect(...args);
    }
  },
};
globalThis.fetch = Object.assign(guarded.fetch, {
  preconnect: guarded.preconnect,
});

class GuardedWebSocket extends globalThis.WebSocket {
  constructor(...args: ConstructorParameters<typeof WebSocket>) {
    const [url, options] = args;
    const refusal = refusalOfUrls([requestUrl(url), proxyUrl(options)]);
    if (refusal !== null) {
      throw refusal;
    }
    super(...args);
  }
}
replaced("WebSocket", Reflect.set(globalThis, "WebSocket", GuardedWebSocket));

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
  if (isSocketFile(path) || typeof host !== "string") {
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

/** The names answered as not found, by the error that says so. */
const notFoundNames = new WeakMap<object, string>();

type NameQueryFailure = { errno?: number; syscall: string };

/** The runtime's error for a name that is not found. */
const nameNotFound = (hostname: string, failure: NameQueryFailure): Error => {
  const error = Object.assign(
    new Error(`${failure.syscall} ENOTFOUND ${hostname}`),
    { ...failure, code: "ENOTFOUND", hostname },
  );
  notFoundNames.set(error, hostname);
  return error;
};

/** The hosts a caller's lookup leads a connection to. */
const lookupTargets = (error: unknown, answer: unknown): string[] => {
  if (error === null || error === undefined) {
    return resolvedAddresses(answer);
  }
  // The name was only looked up to connect to it, which needs a stand-in. The
  // lookup may pass the answer on as the cause of an error of its own.
  const causes = new Set<object>();
  let cause: unknown = error;
  while (isRecord(cause) && !causes.has(cause)) {
    causes.add(cause);
    cause = cause["cause"];
  }
  return Array.from(causes).flatMap(
    (failure) => notFoundNames.get(failure) ?? [],
  );
};

/** The caller's lookup, answering with a refusal for an address outside. */
const checkedLookup =
  (lookup: (...args: unknown[]) => unknown, openedAt: CallSite) =>
  (host: unknown, options: unknown, callback: unknown): unknown =>
    lookup(
      host,
      options,
      (error: unknown, answer: unknown, family: unknown) => {
        if (!isFunction(callback)) {
          return;
        }
        const refusal = lookupTargets(error, answer)
          .map((target) => refusalOf(target, openedAt))
          .find((candidate) => candidate !== null);
        callback(refusal ?? error, answer, family);
      },
    );

const nodeConnect: unknown = Reflect.get(Socket.prototype, "connect");
const processConnect = isFunction(nodeConnect)
  ? nodeConnect
  : panic("node:net sockets have no connect");
replaced(
  "Socket.prototype.connect",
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
            {
              ...target.options,
              lookup: checkedLookup(target.lookup, callSite()),
            },
            target.listener,
          ]);
        default:
          target satisfies never;
          return panic("Unhandled connect target");
      }
    },
  ),
);

const bunConnect: unknown = Reflect.get(Bun, "connect");
const processBunConnect = isFunction(bunConnect)
  ? bunConnect
  : panic("Bun has no connect");
replaced(
  "Bun.connect",
  Reflect.set(Bun, "connect", (options: unknown): unknown => {
    // Without a host name the options name a socket file.
    const host = isRecord(options) ? options["hostname"] : undefined;
    const refusal = typeof host === "string" ? refusalOf(host) : null;
    return refusal === null
      ? processBunConnect(options)
      : Promise.reject(refusal);
  }),
);

const NAME_QUERY = /^(?:lookup|resolve|reverse)/u;

/** The queries about an address; Bun itself turns down a name there. */
const ADDRESS_QUERIES: ReadonlySet<string> = new Set([
  "lookupService",
  "reverse",
]);

/** The record type a `query` asks for; `resolve` takes it as an argument. */
const recordTypeOf = (query: string, argument: unknown): string => {
  switch (query) {
    case "resolve":
      return typeof argument === "string" ? argument : "A";
    case "resolve4":
      return "A";
    case "resolve6":
      return "AAAA";
    default:
      return query.slice("resolve".length);
  }
};

/** libuv's number for a name `getaddrinfo` does not find, on every system. */
const EAI_NONAME = -3008;

/** What Bun names as failed, such as `queryMx` for `resolveMx`. */
const failureOf = (query: string, argument: unknown): NameQueryFailure => {
  if (query === "lookup") {
    return { errno: EAI_NONAME, syscall: "getaddrinfo" };
  }
  const type = recordTypeOf(query, argument);
  return { syscall: `query${type.slice(0, 1)}${type.slice(1).toLowerCase()}` };
};

/** The answer to a name query that may not leave this machine. */
const nameQueryError = (
  query: string,
  [host, argument]: readonly unknown[],
): Error | null => {
  if (typeof host !== "string") {
    return null;
  }
  if (ADDRESS_QUERIES.has(query)) {
    return isIP(host) === 0 ? null : refusalOf(host);
  }
  return policy.isNotFound(host)
    ? nameNotFound(host, failureOf(query, argument))
    : refusalOf(host);
};

/** Keeps the name queries of one `node:dns` object on this machine. */
const guardNameQueries = (owner: object): void => {
  for (const name of Object.getOwnPropertyNames(owner)) {
    const query: unknown = Reflect.get(owner, name);
    if (!NAME_QUERY.test(name) || !isFunction(query)) {
      continue;
    }
    const guardedQuery = function (this: unknown, ...args: unknown[]): unknown {
      const error = nameQueryError(name, args);
      if (error === null) {
        return Reflect.apply(query, this, args);
      }
      const callback = args.at(-1);
      if (!isFunction(callback)) {
        return Promise.reject(error);
      }
      queueMicrotask(() => {
        callback(error);
      });
      return undefined;
    };
    // `util.promisify` reads from them which answers of a query to name.
    Object.defineProperties(
      guardedQuery,
      Object.getOwnPropertyDescriptors(query),
    );
    replaced(name, Reflect.set(owner, name, guardedQuery));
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
