// What the app's native side gives its JavaScript before the bundle runs,
// answered with stand-ins. Runs in the phone's engine ahead of the bundle:
// types only, no imports.

/** The modules this platform's build lacks; asking for one gets nothing. */
declare const ABSENT_MODULES: readonly string[];

type ReportedException = {
  message: string;
  stack?: { column: number; lineNumber: number; methodName: string }[];
};

/** Everything the bundle reported as an error (read by finish.ts). */
const problems: string[] = [];

/** Stands for any native value: call it, read from it, build with it. */
const anything = (): object => {
  const known = new Map<string | symbol, unknown>();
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
        known.set(key, anything());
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
  // React Native's own defaults for its features, as the app has them.
  ["NativeReactNativeFeatureFlagsCxx", undefined],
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

const ERROR_LEVEL = 3;

Object.assign(globalThis, {
  RN$Bridgeless: true,
  RN$registerCallableModule: nothing,
  __turboModuleProxy: nativeModule,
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
