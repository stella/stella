// What the app's native side gives its JavaScript before the bundle runs,
// answered with stand-ins. Runs in the phone's engine ahead of the bundle:
// types only, no imports.

/** The modules this platform's build lacks; asking for one gets nothing. */
declare const ABSENT_MODULES: readonly string[];
/** The configuration the build carries (`app.config.ts`). */
declare const APP_CONFIG: object;

type ReportedException = {
  message: string;
  stack?: { column: number; lineNumber: number; methodName: string }[];
};

/** Everything the bundle reported as an error (read by finish.ts). */
const problems: string[] = [];

/**
 * Stands for any native value: call it, read from it, build with it. It
 * answers `given` where that has a name, and more of itself elsewhere.
 */
const anything = (given: object = {}): object => {
  const known = new Map<string | symbol, unknown>(Object.entries(given));
  // A plain function, so the stand-in can also be constructed.
  const target = function target() {
    return undefined;
  };
  return new Proxy(target, {
    apply: () => anything(),
    construct: () => ({}),
    get: (_target, key) => {
      if (key === "then") {
        return undefined;
      }
      if (key === "prototype") {
        return target.prototype;
      }
      if (key === Symbol.toPrimitive) {
        return () => "";
      }
      if (key === Symbol.iterator) {
        return () => [][Symbol.iterator]();
      }
      if (!known.has(key)) {
        known.set(
          key,
          // Expo's name for a call that answers later: it finds nothing.
          typeof key === "string" && key.endsWith("Async")
            ? async () => await Promise.resolve(null)
            : anything(),
        );
      }
      return known.get(key);
    },
    set: (_target, key, value) => {
      known.set(key, value);
      return true;
    },
  });
};

const withConstants = (constants: object) => ({
  getConstants: () => constants,
});
const nothing = () => undefined;
const display = { fontScale: 1, height: 852, scale: 3, width: 393 };
const physicalDisplay = { ...display, densityDpi: 480 };

const nativeModules = new Map<string, unknown>([
  // It answers for no feature, so each keeps React Native's own default.
  ["NativeReactNativeFeatureFlagsCxx", {}],
  // Part of development builds only.
  ["EXDevLauncher", undefined],
  // The app as built, before any update: Expo parses these while it loads.
  ["ExpoUpdates", anything({ initialContext: {}, manifestString: "{}" })],
  ["ExponentConstants", anything({ manifest: APP_CONFIG })],
  [
    "DeviceInfo",
    withConstants({
      Dimensions: {
        screen: display,
        screenPhysicalPixels: physicalDisplay,
        window: display,
        windowPhysicalPixels: physicalDisplay,
      },
    }),
  ],
  [
    "ExceptionsManager",
    {
      dismissRedbox: nothing,
      reportException: ({ message, stack = [] }: ReportedException) => {
        const frames = stack
          .slice(0, 12)
          .map(
            ({ column, lineNumber, methodName }) =>
              `    at ${methodName} (${lineNumber}:${column})`,
          );
        problems.push([message, ...frames].join("\n"));
      },
    },
  ],
  [
    "I18nManager",
    withConstants({
      doLeftAndRightSwapInRTL: true,
      isRTL: false,
      localeIdentifier: "en_US",
    }),
  ],
  [
    "PlatformConstants",
    withConstants({
      Release: "16",
      Version: 36,
      forceTouchAvailable: false,
      interfaceIdiom: "phone",
      isTesting: false,
      osVersion: "26.0",
      reactNativeVersion: { major: 0, minor: 0, patch: 0 },
      systemName: "iOS",
      uiMode: "normal",
    }),
  ],
  ["SourceCode", withConstants({ scriptURL: "file:///main.jsbundle" })],
]);
for (const name of ABSENT_MODULES) {
  nativeModules.set(name, undefined);
}

const nativeModule = (name: string | symbol): unknown => {
  if (typeof name !== "string") {
    return undefined;
  }
  if (!nativeModules.has(name)) {
    nativeModules.set(name, anything());
  }
  return nativeModules.get(name);
};
const modulesByName = new Proxy(
  {},
  {
    get: (_target, name) => nativeModule(name),
    has: (_target, name) => nativeModule(name) !== undefined,
  },
);

/** The classes Expo's native side installs; the app's own extend them. */
class Emitter {
  addListener = () => ({ remove: nothing });
  emit = nothing;
  listenerCount = () => 0;
  removeAllListeners = nothing;
  removeListener = nothing;
}
class SharedObject extends Emitter {
  release = nothing;
}
class SharedRef extends SharedObject {}
class NativeModule extends Emitter {}

type DefineModule = (factory: unknown, id: number, ...rest: unknown[]) => void;

/**
 * Every module the bundle holds (read by finish.ts). A page's own modules
 * load only when it opens, so starting the app does not reach them.
 */
const moduleIds: number[] = [];
let defineModule: DefineModule | undefined;
Object.defineProperty(globalThis, "__d", {
  configurable: true,
  get: () => defineModule,
  set: (define: DefineModule) => {
    defineModule = (factory, id, ...rest) => {
      moduleIds.push(id);
      define(factory, id, ...rest);
    };
  },
});

const ERROR_LEVEL = 3;

/** Phones build the engine with the system's own formatters; here it has none. */
const systemIntl = new Proxy(
  {},
  {
    get: () =>
      new Proxy(anything({ supportedLocalesOf: () => ["en"] }), {
        construct: () => anything(),
      }),
  },
);

Object.assign(globalThis, {
  ...("Intl" in globalThis ? {} : { Intl: systemIntl }),
  RN$Bridgeless: true,
  RN$registerCallableModule: nothing,
  __nativeComponentRegistry__hasComponent: () => true,
  __reanimatedModuleProxy: anything(),
  __turboModuleProxy: nativeModule,
  __workletsModuleProxy: anything(),
  bundleModuleIds: moduleIds,
  bundleProblems: problems,
  cancelAnimationFrame: nothing,
  cancelIdleCallback: nothing,
  clearImmediate: nothing,
  clearInterval: nothing,
  clearTimeout: nothing,
  expo: {
    EventEmitter: Emitter,
    NativeModule,
    SharedObject,
    SharedRef,
    getViewConfig: () => ({ directEventTypes: {}, validAttributes: {} }),
    modules: modulesByName,
    uuidv4: () => "00000000-0000-4000-8000-000000000000",
    uuidv5: () => "00000000-0000-5000-8000-000000000000",
  },
  nativeFabricUIManager: anything(),
  nativeLoggingHook: (message: string, level: number) => {
    if (level >= ERROR_LEVEL) {
      problems.push(message);
    }
  },
  nativeModuleProxy: modulesByName,
  nativePerformanceNow: () => 0,
  requestAnimationFrame: () => 1,
  requestIdleCallback: () => 1,
  setImmediate: () => 1,
  setInterval: () => 1,
  setTimeout: () => 1,
});
