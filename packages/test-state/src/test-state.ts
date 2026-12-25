import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  onTestFinished,
} from "bun:test";

import { checkEnvWrite } from "./env-write-guard";

const activeFiles = new Set<string>();

type TestStateOptions<Config extends object> = {
  file: string;
  config: Config;
};

/** Reads a property now and returns the undo that puts it back. */
const propertyRestore = (target: object, key: PropertyKey) => {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  const restoreAccessor = (() => {
    if (descriptor?.get !== undefined && descriptor.set !== undefined) {
      const value: unknown = descriptor.get.call(target);
      return () => descriptor.set?.call(target, value);
    }
    return undefined;
  })();
  return () => {
    const restored =
      descriptor === undefined
        ? Reflect.deleteProperty(target, key)
        : Reflect.defineProperty(target, key, descriptor);
    if (!restored) {
      panic(`Could not restore test configuration key ${String(key)}`);
    }
    restoreAccessor?.();
  };
};

type ConfigWriter<Config extends object> = {
  setConfig: <Key extends keyof Config>(key: Key, value: Config[Key]) => void;
};

type ScopedTestConfig<Config extends object> = ConfigWriter<Config> & {
  /** Writes to another object, undone together with those to `config`. */
  forConfig: <Target extends object>(target: Target) => ConfigWriter<Target>;
};

/** What puts each write of one `withTestConfig` back, in writing order. */
type ConfigScope = (() => void)[];

const openScopes = new Set<ConfigScope>();

const closeScope = (scope: ConfigScope) => {
  if (!openScopes.delete(scope)) {
    return;
  }
  for (const undo of scope.toReversed()) {
    undo();
  }
};

/** Innermost first: an outer scope may have written the same key. */
const closeOpenScopes = () => {
  for (const scope of Array.from(openScopes).toReversed()) {
    closeScope(scope);
  }
};

/**
 * Configuration writes undone when `run` settles or its test ends, whichever
 * comes first: a run that outlives its test, as after a time limit, neither
 * leaves its configuration to the next one nor writes there. For helpers
 * shared by test files: a fixture made at a helper's import time belongs to
 * the first file that imports it and is closed for the next one in the same
 * process.
 */
export const withTestConfig = async <Config extends object, Value>(
  config: Config,
  run: (state: ScopedTestConfig<Config>) => Promise<Value>,
): Promise<Value> => {
  const scope: ConfigScope = [];
  openScopes.add(scope);
  onTestFinished(closeOpenScopes);
  const forConfig = <Target extends object>(
    target: Target,
  ): ConfigWriter<Target> => ({
    setConfig: (key, value) => {
      if (!openScopes.has(scope)) {
        panic(
          `Could not set test configuration key ${String(key)}: its scope closed when its run settled or its test ended`,
        );
      }
      if (target === process.env) {
        checkEnvWrite(String(key));
      }
      scope.push(propertyRestore(target, key));
      target[key] = value;
    },
  });
  try {
    return await run({ ...forConfig(config), forConfig });
  } finally {
    closeScope(scope);
  }
};

// Call in the test file's registration scope: hooks registered at module
// import time belong to the importing file only once, not to every consumer.
export const createTestState = <Config extends object>({
  file,
  config,
}: TestStateOptions<Config>) => {
  if (activeFiles.has(file)) {
    panic(`Register one test state fixture per file: ${file}`);
  }
  if (Bun.argv.includes("--concurrent")) {
    panic("Test state fixtures require serial tests");
  }
  activeFiles.add(file);
  const fileRestores = new Map<PropertyKey, () => void>();
  const testRestores = new Map<PropertyKey, () => void>();
  const suiteRestores = new Set<Map<PropertyKey, () => void>>();
  let phase:
    | { type: "file" }
    | { type: "test" }
    | { type: "suite"; restores: Map<PropertyKey, () => void> }
    | { type: "closed" } = { type: "file" };

  const closedMessage = `Test state fixture for ${file} is closed. Move the mutation into a test/beforeEach.`;
  const assertOpen = () => {
    if (phase.type === "closed") {
      panic(closedMessage);
    }
  };

  const capture = (key: PropertyKey, restore: () => void) => {
    const restores = (() => {
      switch (phase.type) {
        case "file":
          return fileRestores;
        case "test":
          return testRestores;
        case "suite":
          return phase.restores;
        case "closed":
          break;
      }
      return panic(closedMessage);
    })();
    if (!restores.has(key)) {
      restores.set(key, restore);
    }
  };
  const restore = (restores: Map<PropertyKey, () => void>) => {
    for (const undo of Array.from(restores.values()).toReversed()) {
      undo();
    }
    restores.clear();
  };
  const captureEnv = (key: string) => {
    const value = process.env[key];
    capture(`env:${key}`, () => {
      if (value === undefined) {
        if (!Reflect.deleteProperty(process.env, key)) {
          panic(`Could not restore test environment key ${key}`);
        }
      } else {
        process.env[key] = value;
      }
    });
  };
  const configKeys = new WeakMap<object, Map<PropertyKey, symbol>>();
  const captureConfig = (target: object, key: PropertyKey) => {
    let keys = configKeys.get(target);
    if (keys === undefined) {
      keys = new Map();
      configKeys.set(target, keys);
    }
    const property = typeof key === "symbol" ? key : String(key);
    let identity = keys.get(property);
    if (identity === undefined) {
      identity = Symbol(String(key));
      keys.set(property, identity);
    }
    capture(identity, propertyRestore(target, key));
  };
  const setEnv = (key: string, value: string) => {
    checkEnvWrite(key);
    captureEnv(key);
    process.env[key] = value;
  };

  const forConfig = <Target extends object>(target: Target) => {
    const checkWrite = (key: PropertyKey) => {
      if (target === process.env) {
        checkEnvWrite(String(key));
      }
    };
    return {
      setConfig: <Key extends keyof Target>(key: Key, value: Target[Key]) => {
        checkWrite(key);
        captureConfig(target, key);
        target[key] = value;
      },
      deleteConfig: (key: keyof Target) => {
        checkWrite(key);
        captureConfig(target, key);
        if (!Reflect.deleteProperty(target, key)) {
          panic(`Could not delete test configuration key ${String(key)}`);
        }
      },
      patchConfig: (values: Partial<Target>) => {
        assertOpen();
        for (const key of Reflect.ownKeys(values)) {
          checkWrite(key);
          captureConfig(target, key);
          if (!Reflect.set(target, key, Reflect.get(values, key))) {
            panic(`Could not set test configuration key ${String(key)}`);
          }
        }
      },
    };
  };

  beforeEach(() => {
    // A later teardown hook can write after our afterEach has already run.
    restore(testRestores);
    phase = { type: "test" };
  });
  afterEach(() => {
    // A scope still open was opened over what the test had set before.
    closeOpenScopes();
    restore(testRestores);
  });
  afterAll(() => {
    phase = { type: "closed" };
    restore(testRestores);
    for (const restores of Array.from(suiteRestores).toReversed()) {
      restore(restores);
    }
    suiteRestores.clear();
    restore(fileRestores);
    activeFiles.delete(file);
  });

  return {
    /** `timeoutMs` bounds a setup slower than the runner's default. */
    beforeAll: (setup: () => void | Promise<void>, timeoutMs?: number) => {
      assertOpen();
      const restores = new Map<PropertyKey, () => void>();
      beforeAll(async () => {
        assertOpen();
        restore(testRestores);
        suiteRestores.add(restores);
        phase = { type: "suite", restores };
        try {
          await setup();
        } finally {
          phase = { type: "test" };
        }
      }, timeoutMs);
      afterAll(() => {
        if (phase.type === "closed" || !suiteRestores.has(restores)) {
          return;
        }
        restore(testRestores);
        // Several setup hooks in one suite must unwind in reverse write order.
        for (const active of Array.from(suiteRestores).toReversed()) {
          restore(active);
          suiteRestores.delete(active);
          if (active === restores) {
            break;
          }
        }
      });
    },
    setEnv,
    setEnvIfAbsent: (key: string, value: string) => {
      assertOpen();
      checkEnvWrite(key);
      if (process.env[key] === undefined) {
        setEnv(key, value);
      }
    },
    deleteEnv: (key: string) => {
      checkEnvWrite(key);
      captureEnv(key);
      if (!Reflect.deleteProperty(process.env, key)) {
        panic(`Could not delete test environment key ${key}`);
      }
    },
    ...forConfig(config),
    forConfig,
  };
};
