import { panic } from "better-result";
import { afterAll, afterEach, beforeEach, mock } from "bun:test";

import { restoreRealTimers } from "@stll/property-testing/fake-timers";
import { reactCompilerBunPlugin } from "@stll/scripts/src/react-compiler-bun-plugin";
import { DEFAULT_WAIT_TIMEOUT_MS } from "@stll/test-kit";

import englishMessages from "@/i18n/langs/en.json";
import {
  installDomNetworkGuard,
  markTestEnded,
  markTestStarted,
  reportRefusedRequests,
} from "@/testing/dom-network-guard";
import { currentTestIsomorphicHalf } from "@/testing/isomorphic-half";
import {
  markNetworkGlobalsRunEnded,
  markNetworkGlobalsTestEnded,
  markNetworkGlobalsTestStarted,
  reportLeftNetworkGlobals,
} from "@/testing/network-globals-guard";
import { installScrollStyles } from "@/testing/scroll-styles";
import {
  installTimerGuard,
  markTimerTestEnded,
  markTimerTestStarted,
  reportLeakedTimers,
} from "@/testing/timer-guard";

declare global {
  /** Whether React expects updates inside `act()`; React reads it by name. */
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

// This is a hang guard, not a speed assertion. Testing Library binds `screen`
// to the document present when it is first loaded, so it is loaded only once
// a DOM test file has installed its document; a test without one never loads
// it here.
let waitTimeoutConfigured = false;
const configureWaitTimeout = async () => {
  if (waitTimeoutConfigured || typeof document === "undefined") {
    return;
  }
  waitTimeoutConfigured = true;
  const { configure } = await import("@testing-library/dom");
  configure({ asyncUtilTimeout: DEFAULT_WAIT_TIMEOUT_MS });
};

// React asks for this flag in the shared setup of tests that use `act()`.
// Testing Library sets it for the files that load it; the others drive React
// directly. A file that sets the flag itself keeps its value.
const configureActEnvironment = () => {
  if (
    typeof document !== "undefined" &&
    globalThis.IS_REACT_ACT_ENVIRONMENT === undefined
  ) {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  }
};

// Tests run components with the same memoization as the Vite build.
Bun.plugin(reactCompilerBunPlugin);

// Vite turns `?worker&url` (and `?sharedworker&url`) imports into emitted asset
// URLs; Bun tests do not run Vite's worker asset plugin. Registering this once
// in the shared preload prevents test-order-dependent `Missing 'default' export`
// errors whenever a component lazily imports a worker-backed module.
Bun.plugin({
  name: "vite-worker-url",
  setup(build) {
    build.onLoad({ filter: /\?(?:shared)?worker&url$/u }, () => ({
      contents: 'export default "/worker.js";',
      loader: "js",
    }));
  },
});

// The build writes the boot chain chunk table (see
// scripts/boot-chain-preloads-plugin.ts); tests, like development, serve
// source modules and have no chunks to link.
Bun.plugin({
  name: "boot-chain-preloads",
  setup(build) {
    // Bun reads `virtual:x` as path `x` in the `virtual` namespace.
    build.onLoad(
      { filter: /^stella-boot-chain-preloads$/u, namespace: "virtual" },
      () => ({
        contents: 'export const bootChainPreloads = { kind: "unbundled" };',
        loader: "js",
      }),
    );
  },
});

// Tests must never inherit a developer deployment URL. A single preload owns
// this process-wide value so test files can restore it safely.
Object.assign(import.meta.env, {
  VITE_API_URL: "http://localhost:3001",
  VITE_DOCUMENTS_BUCKET: "stella",
  VITE_DOCUMENTS_ENDPOINT: "http://localhost:9000",
});

// DOM tests never reach a real server; a request they leave unmocked fails
// the test it happened in (see `installDomNetworkGuard`).
installDomNetworkGuard();

// Bun does not run Start's build transform. DOM tests select the browser half
// by default; a server fixture can select the server half inside a real request.
// The stubs package (behind `@tanstack/react-start`) is replaced whole, so the
// preload loads nothing; its env-only helpers are identity functions.
type IsomorphicHalf = (...args: never[]) => unknown;
await mock.module("@tanstack/start-fn-stubs", () => ({
  createClientOnlyFn: <Fn>(fn: Fn) => fn,
  createServerOnlyFn: <Fn>(fn: Fn) => fn,
  createIsomorphicFn: () => {
    let clientHalf: IsomorphicHalf | undefined;
    let serverHalf: IsomorphicHalf | undefined;
    const isomorphic = Object.assign(
      (...args: never[]) => {
        const half =
          currentTestIsomorphicHalf() === "server" ? serverHalf : clientHalf;
        return half?.(...args);
      },
      {
        server: (half: IsomorphicHalf) => {
          serverHalf = half;
          return isomorphic;
        },
        client: (half: IsomorphicHalf) => {
          clientHalf = half;
          return isomorphic;
        },
      },
    );
    return isomorphic;
  },
}));

// Tests run with the whole English catalog, as the app does once its root has
// loaded a locale; a key that exists in no domain still fails the test. A
// module that translates without importing the store reads the translators
// installed here. Their handlers fail on every message error, as
// `@/i18n/intl-errors` does in tests, without importing that module: its
// telemetry owner reads the environment and API configuration, which a test
// may set before it imports them, so the preload must not evaluate them
// first.
const { createTranslators, getTranslator, setTranslators } =
  await import("@/i18n/translator");
const preloadTranslators = createTranslators(
  { status: "ready", locale: "en", messages: englishMessages },
  {
    onError: (error) => panic(error.message, error),
    getMessageFallback: ({ key, namespace }) =>
      namespace === undefined ? key : `${namespace}.${key}`,
  },
);
setTranslators(preloadTranslators);

// The store starts on the shell and installs the shell's translators when it
// loads. For the same reason the preload does not import it; once a test file
// has, every test starts from the whole English catalog, whatever locale or
// in-flight load an earlier test (in this file or another one sharing the
// process) left behind. Only the store and `@/testing/i18n-catalog`, which
// imports it, replace the preload's translators, so a replacement is the
// signal that the store has loaded: the module registry is not readable here
// without a lint-banned `require.cache`. A test that needs the shell calls
// `startFromShell` from there.
const startFromReadyEnglishCatalog = async () => {
  if (getTranslator() === preloadTranslators.full) {
    return;
  }
  const { startFromReadyEnglish } = await import("@/testing/i18n-catalog");
  startFromReadyEnglish();
};

// A timer a test starts never outlives it (see `installTimerGuard`).
installTimerGuard();

beforeEach(async () => {
  markNetworkGlobalsTestStarted(Bun.main);
  markTestStarted();
  markTimerTestStarted();
  configureActEnvironment();
  installScrollStyles();
  await configureWaitTimeout();
  await startFromReadyEnglishCatalog();
});

afterEach(() => {
  markNetworkGlobalsTestEnded();
  markTestEnded();
  markTimerTestEnded();
  // After the guard has cancelled the test's own leaked timers, so the drain
  // fires only what libraries left on a fake clock (see `restoreRealTimers`).
  restoreRealTimers();
  reportRefusedRequests();
  reportLeakedTimers();
});

afterAll(() => {
  markNetworkGlobalsRunEnded();
  reportLeftNetworkGlobals();
  reportRefusedRequests();
  reportLeakedTimers();
});
