import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";

import { provideExclusiveGateTestStore } from "@stll/case-law-adapters/publisher-gate-fixture-state";
import { Temporal } from "@stll/time";

/** A public holiday, when an exclusive gate is open all day. */
const OPEN_AT = Temporal.Instant.from("2026-01-01T11:00:00Z").epochMilliseconds;

// A stubbed request reaches no publisher, so an exclusive gate admits it at
// once. Without a stub the gate finds no store and refuses, and a test whose
// subject is the gate brings its own store.
const admitStubbedRequests = () =>
  provideExclusiveGateTestStore({
    redis: () => ({
      send: (_command, args) =>
        args[2]?.endsWith(":connection") === true ? 1 : 0,
    }),
    now: () => OPEN_AT,
  });

type FetchInterception = { wrapper: typeof fetch; delegate: typeof fetch };
let interception: FetchInterception | undefined;

// The accessor exposes the wrapper, while ownership belongs to its current delegate.
const currentFetchReplacement = () =>
  interception?.wrapper === globalThis.fetch
    ? interception.delegate
    : globalThis.fetch;

/** A scoped replacement; restoring one owner must not conceal another owner's leak. */
export const installTestFetch = (replacement: typeof fetch) => {
  let previous = currentFetchReplacement();
  globalThis.fetch = replacement;
  let admission = admitStubbedRequests();
  return {
    install: () => {
      if (currentFetchReplacement() === replacement) {
        return;
      }
      previous = currentFetchReplacement();
      globalThis.fetch = replacement;
      admission.withdraw();
      admission = admitStubbedRequests();
    },
    restore: () => {
      admission.withdraw();
      if (currentFetchReplacement() === replacement) {
        globalThis.fetch = previous;
      }
    },
  };
};

/**
 * A refusal fault: requests `refuses` matches are answered by `answer` at
 * once, and every other request passes through. Neither callback is handed
 * the real fetch, so a refused request's answer can never wait on the
 * service behind it: a client that reads a refusal by how fast it came back
 * then reads the same outcome on every runner. Persist anything the refusal
 * must find in place before installing the fault.
 */
export const installTestRefusal = ({
  refuses,
  answer,
}: {
  refuses: (request: { url: URL; body: string }) => boolean;
  answer: () => Response;
}) => {
  const passThrough = currentFetchReplacement();
  const fault = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
    );
    const body = await refusalBodyOf(input, init);
    return refuses({ url, body }) ? answer() : await passThrough(input, init);
  };
  const { restore } = installTestFetch(
    Object.assign(fault, { preconnect: passThrough.preconnect }),
  );
  // No `install`: the pass-through is the fetch this fault was installed
  // over, so it cannot move into another scope.
  return { restore };
};

/**
 * The text a refusal fault matches on. A body it cannot read as text fails
 * the test: read as empty, its request would pass through unrefused.
 */
const refusalBodyOf = async (
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): Promise<string> => {
  const body = init?.body;
  if (typeof body === "string") {
    return body;
  }
  if (body === null) {
    // An explicit null clears a request's own body.
    return "";
  }
  if (body !== undefined) {
    return panic("A refusal fault reads string request bodies only");
  }
  return input instanceof Request ? await input.clone().text() : "";
};

type FetchInstallation = ReturnType<typeof installTestFetch>;
type FetchSuite = { replacement?: typeof fetch };

/** Register in the consuming test file, so its teardown precedes the fetch guard. */
export const createTestFetch = () => {
  const installations: FetchInstallation[] = [];
  const suites: FetchSuite[] = [];
  let fileReplacement: typeof fetch | undefined;
  let phase:
    | { type: "registration" }
    | { type: "suite"; suite: FetchSuite }
    | { type: "test" }
    | { type: "closed" } = { type: "registration" };
  const restore = () => {
    for (const installation of installations.toReversed()) {
      installation.restore();
    }
    installations.length = 0;
  };
  const install = (replacement: typeof fetch) => {
    const installation = installTestFetch(replacement);
    installations.push(installation);
  };
  beforeEach(() => {
    restore();
    phase = { type: "test" };
    const replacement =
      suites.findLast((suite) => suite.replacement !== undefined)
        ?.replacement ?? fileReplacement;
    if (replacement !== undefined) {
      install(replacement);
    }
  });
  afterEach(restore);
  afterAll(() => {
    restore();
    phase = { type: "closed" };
  });
  return {
    set: <Replacement extends typeof fetch>(
      replacement: Replacement,
    ): Replacement => {
      switch (phase.type) {
        case "registration":
          fileReplacement = replacement;
          break;
        case "suite":
          phase.suite.replacement = replacement;
          install(replacement);
          break;
        case "test":
          install(replacement);
          break;
        case "closed":
          panic(
            "Test fetch fixture is closed; register it in the consuming test file",
          );
      }
      return replacement;
    },
    restore,
    beforeAll: (setup: () => void | Promise<void>, timeout?: number) => {
      const suite: FetchSuite = {};
      beforeAll(async () => {
        restore();
        suites.push(suite);
        phase = { type: "suite", suite };
        try {
          await setup();
        } finally {
          restore();
          phase = { type: "test" };
        }
      }, timeout);
      afterAll(() => {
        restore();
        const index = suites.indexOf(suite);
        if (index !== -1) {
          suites.splice(index, 1);
        }
      });
    },
  };
};

export const withTestFetch = async <T>(
  replacement: typeof fetch,
  operation: () => Promise<T>,
): Promise<T> => {
  const installation = installTestFetch(replacement);
  try {
    return await operation();
  } finally {
    installation.restore();
  }
};

/** Intercept replacements made by nested fixture builders, restoring the descriptor too. */
export const withTestFetchInterceptor = async <T>(
  intercept: (
    input: Parameters<typeof fetch>[0],
    init: RequestInit | undefined,
    delegate: typeof fetch,
  ) => Promise<Response>,
  operation: () => Promise<T>,
): Promise<T> => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  const original = globalThis.fetch;
  const previousInterception = interception;
  const wrapper = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      await intercept(input, init, currentInterception.delegate),
    { preconnect: original.preconnect },
  );
  const currentInterception = { wrapper, delegate: original };
  const admission = admitStubbedRequests();
  interception = currentInterception;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    get: () => wrapper,
    set: (replacement: typeof fetch) => {
      currentInterception.delegate = replacement;
    },
  });
  try {
    return await operation();
  } finally {
    admission.withdraw();
    interception = previousInterception;
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, "fetch");
    } else {
      Object.defineProperty(globalThis, "fetch", descriptor);
    }
  }
};
