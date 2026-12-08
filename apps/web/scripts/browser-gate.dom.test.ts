import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";

import floor from "../src/lib/browser-support/browser-floor.gen.json";
import {
  BOOT_NOTICE_ID,
  BOOT_STOPPED_GLOBAL,
  BOOTED_GLOBAL,
  BROWSER_UPDATE_HELP,
  CLASSIFY_ERROR_GLOBAL,
  DETECTED_BROWSER_GLOBAL,
} from "../src/lib/browser-support/browser-update";
import { CONTACT_EMAIL } from "../src/lib/platform/contact";
import {
  BOOT_DEADLINE_MS,
  currentBrowserGate,
  ERROR_SETTLE_MS,
  GATE_MODES,
  gateApis,
  type GateMode,
  readFloorProbes,
  readGateMessages,
  renderBrowserGate,
  renderBrowserGateModule,
  SYNTAX_PROBE_NAME,
  SYNTAX_PROBE_SCRIPT,
  UNSUPPORTED_BROWSER_FLAG,
} from "./browser-gate";

// Runs the generated scripts the way a browser runs classic scripts: in a
// fresh realm whose global is the page's window, with a real document.
// Removing a built-in from that realm stands in for a browser that lacks it;
// skipping the syntax probe stands in for one that cannot parse it. Timers
// and window events are driven by the test.

const MESSAGES = readGateMessages();
const EN = MESSAGES["en"];
if (EN === undefined) {
  throw new Error("no English gate messages");
}
const ORIGIN = "https://app.example.test";
const SHIPPED_APIS = gateApis(readFloorProbes());
// Every path shape the gate probes, whatever the floor needs today.
const FIXTURE_APIS = [
  "Promise.try",
  "Math.sumPrecise",
  "Iterator",
  "Iterator.prototype.filter",
  "Iterator.prototype.toArray",
];
// One of each shape the classifier knows: a global and a static member.
const FIXTURE_KNOWN = ["Temporal", "Uint8Array.fromBase64"];
const gateIn = (
  locale: string,
  {
    apis = FIXTURE_APIS,
    mode = "page",
  }: { apis?: readonly string[]; mode?: GateMode } = {},
) => {
  const messages = MESSAGES[locale];
  if (messages === undefined) {
    throw new Error(`no gate messages in ${locale}`);
  }
  return renderBrowserGate({
    apis,
    knownApis: FIXTURE_KNOWN,
    locale,
    messages,
    mode,
  });
};

const UA = {
  firefox:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:128.0) Gecko/20100101 Firefox/128.0",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0",
  safari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  unknown: "Mozilla/5.0 (X11; Linux x86_64) SomeBrowser/3",
} as const;

const WEB_API_ROOTS = [
  ...new Set(SHIPPED_APIS.map((api) => api.split(".")[0] ?? "")),
].filter((root) => root !== "" && root !== "window");

// Every key `value` and its prototypes define, as configurable own keys of
// `target`, read through descriptors so no accessor runs.
const copyKeys = (value: object, target: object) => {
  for (
    let source: object | null = value;
    source !== null &&
    source !== Object.prototype &&
    source !== Function.prototype;
    source = Reflect.getPrototypeOf(source)
  ) {
    for (const key of Reflect.ownKeys(source)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
      if (descriptor !== undefined && !Object.hasOwn(target, key)) {
        Reflect.defineProperty(target, key, {
          ...descriptor,
          configurable: true,
        });
      }
    }
  }
  return target;
};
const standIn = (value: unknown): unknown => {
  if (typeof value === "function") {
    // An arrow has no prototype of its own, so the copy's can be set.
    const copy = copyKeys(value, () => undefined);
    const prototype: unknown = Reflect.get(value, "prototype");
    Reflect.set(
      copy,
      "prototype",
      typeof prototype === "object" && prototype !== null
        ? copyKeys(prototype, {})
        : {},
    );
    return copy;
  }
  return typeof value === "object" && value !== null
    ? copyKeys(value, {})
    : value;
};

const windows: Window[] = [];
afterEach(async () => {
  await Promise.all(
    windows.splice(0).map(async (page) => {
      await page.happyDOM.close();
    }),
  );
});

type Listener = (event: unknown) => void;

const runGate = ({
  gate = gateIn("en"),
  remove = [],
  syntax = true,
  userAgent = UA.unknown,
  withBody = true,
}: {
  gate?: string;
  /** Expressions deleted in the realm before the gate runs. */
  remove?: readonly string[];
  /** False skips the syntax probe, as a browser that cannot parse it does. */
  syntax?: boolean;
  userAgent?: string;
  /** False runs the gate as the head script, before `<body>` exists. */
  withBody?: boolean;
}) => {
  const page = new Window({ url: `${ORIGIN}/` });
  windows.push(page);
  const document = page.document;
  let readyState = "loading";
  Reflect.defineProperty(document, "readyState", { get: () => readyState });
  document.documentElement.setAttribute("lang", "en");
  document.documentElement.className = "app-theme";
  if (withBody) {
    document.body.innerHTML = '<div id="app">server-rendered app</div>';
  } else {
    document.body.remove();
  }
  let stops = 0;
  // What the gate writes into the parser's input; "<plaintext hidden>" ends
  // the document there in a browser.
  const writes: string[] = [];
  Reflect.defineProperty(document, "write", {
    value: (html: string) => {
      writes.push(html);
    },
  });
  let reloads = 0;
  const listeners = new Map<string, Listener[]>();
  const timers: (() => void)[] = [];
  const delays: number[] = [];
  const global: Record<string, unknown> = {
    document,
    navigator: { userAgent, maxTouchPoints: 0 },
    location: {
      protocol: "https:",
      host: "app.example.test",
      reload: () => {
        reloads += 1;
      },
    },
    stop: () => {
      stops += 1;
    },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    setTimeout: (callback: () => void, delay: number) => {
      timers.push(callback);
      delays.push(delay);
    },
  };
  global["window"] = global;
  const realm = vm.createContext(global);
  // A fresh realm has the language built-ins only; the web APIs the gate
  // probes stand in as copies of the page's, else the test runtime's, so a
  // removal stays in this realm.
  for (const root of WEB_API_ROOTS) {
    if (!vm.runInContext(`typeof ${root} !== "undefined"`, realm)) {
      global[root] = standIn(
        Reflect.get(page, root) ?? Reflect.get(globalThis, root),
      );
    }
  }
  for (const expression of remove) {
    vm.runInContext(`delete ${expression};`, realm);
  }
  if (syntax) {
    vm.runInContext(SYNTAX_PROBE_SCRIPT, realm, { filename: "syntax-probe" });
  }
  vm.runInContext(gate, realm, { filename: "browser-gate" });
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) {
      listener(event);
    }
  };
  return {
    document,
    global,
    get delays() {
      return delays;
    },
    get missing() {
      return global[UNSUPPORTED_BROWSER_FLAG];
    },
    get reloads() {
      return reloads;
    },
    get stops() {
      return stops;
    },
    get writes() {
      return writes;
    },
    /** The parser reached the body: it exists, and DOMContentLoaded fires. */
    parsed: () => {
      if (document.querySelector("body") === null) {
        const body = document.createElement("body");
        if (writes.includes("<plaintext hidden>")) {
          const rest = document.createElement("plaintext");
          rest.setAttribute("hidden", "");
          rest.textContent = "<script type=module src=/assets/app.js></script>";
          body.append(rest);
        }
        document.documentElement.append(body);
      }
      document.dispatchEvent(new page.Event("DOMContentLoaded"));
    },
    /** The page finished loading: `load` fires. */
    load: () => {
      readyState = "complete";
      emit("load", {});
    },
    /** An error thrown by a script from `filename`. */
    throwFrom: (filename: string, error: Error) => {
      emit("error", { filename, error, message: error.message });
    },
    reject: (reason: unknown) => {
      emit("unhandledrejection", { reason });
    },
    /** Runs `code` in the page's realm, for an error its engine throws. */
    evaluate: (code: string): unknown => vm.runInContext(code, realm),
    /** Runs every timer set so far, as if their delays passed. */
    elapse: () => {
      for (const timer of timers.splice(0)) {
        timer();
      }
    },
  };
};

const textOf = (document: Window["document"], selector: string) =>
  [...document.querySelectorAll(selector)].map((node) => node.textContent);
const linksOf = (document: Window["document"], selector = "main ul a") =>
  [...document.querySelectorAll(selector)].map((link) => [
    link.textContent,
    link.getAttribute("href"),
  ]);
/** The minimums sentence, filled from the pinned snapshot. */
const minimumsIn = (template: string) =>
  template
    .replace("{chrome}", () => floor.app.chrome)
    .replace("{edge}", () => floor.app.edge)
    .replace("{firefox}", () => floor.app.firefox)
    .replace("{safari}", () => floor.app.safari);
const helpLink = (id: keyof typeof BROWSER_UPDATE_HELP) => {
  const help = BROWSER_UPDATE_HELP[id];
  return [
    EN.browserUpdate[help.message].replace("{browser}", () => help.name),
    help.href,
  ];
};

describe("browser gate: update page", () => {
  test("a browser with every API sees the app untouched", () => {
    const run = runGate({});
    expect(run.missing).toBeUndefined();
    expect(run.stops).toBe(0);
    expect(run.writes).toEqual([]);
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBeUndefined();
    expect(run.document.body.dataset["browserGate"]).toBeUndefined();
    expect(run.document.querySelector("#app")?.textContent).toBe(
      "server-rendered app",
    );
    expect(run.document.documentElement.className).toBe("app-theme");
  });

  test("a known browser is named, with its floor and its vendor's update help", () => {
    const run = runGate({ remove: ["Math.sumPrecise"], userAgent: UA.firefox });
    expect(run.missing).toEqual(["Math.sumPrecise"]);
    // The rest of the document is read as hidden text, so no app script is
    // ever parsed; window.stop() would leave Chromium with no paint at all.
    expect(run.writes).toEqual(["<plaintext hidden>"]);
    expect(run.stops).toBe(0);
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBe(true);
    expect(run.global[DETECTED_BROWSER_GLOBAL]).toEqual({
      id: "firefox",
      label: "Firefox 128",
    });
    const { document } = run;
    const title = EN.browserUpdate.titleNamed.replace(
      "{browser}",
      () => "Firefox 128",
    );
    expect(document.title).toBe(title);
    expect(document.body.dataset["browserGate"]).toBe("unsupported");
    expect(document.querySelector("#app")).toBeNull();
    expect(textOf(document, "main h1")).toEqual([title]);
    expect(textOf(document, "main > p")).toEqual([
      EN.browserUpdate.reason,
      minimumsIn(EN.browserUpdate.minimums),
      EN.browserUpdate.otherBrowser,
      EN.browserUpdate.afterUpdate,
    ]);
    expect(textOf(document, "main > p")[1]).toContain(
      `Firefox ${floor.app.firefox}+`,
    );
    expect(linksOf(document)).toEqual([helpLink("firefox")]);
    expect(textOf(document, "main details summary")).toEqual([
      EN.browserUpdate.details,
    ]);
    expect(textOf(document, "main details p")).toEqual([
      EN.browserUpdate.missingFeatures.replace(
        "{features}",
        () => "Math.sumPrecise",
      ),
    ]);
    const [reload] = document.querySelectorAll("button");
    expect(reload?.textContent).toBe(EN.browserUpdate.reload);
    reload?.click();
    expect(run.reloads).toBe(1);
    // The app's theme classes would style the page for an app that never
    // loads; the browser's own colours follow the system's light or dark.
    expect(document.documentElement.className).toBe("");
    expect(document.documentElement.style.colorScheme).toBe("light dark");
  });

  test("an unknown browser gets the generic title and every vendor's help", () => {
    const { document, global } = runGate({ remove: ["Promise.try"] });
    expect(global[DETECTED_BROWSER_GLOBAL]).toBeNull();
    expect(textOf(document, "main h1")).toEqual([EN.browserUpdate.title]);
    expect(linksOf(document)).toEqual([
      helpLink("chrome"),
      helpLink("edge"),
      helpLink("firefox"),
      helpLink("safari"),
    ]);
  });

  test("Safari points at the system update, on the Mac and on iOS", () => {
    const mac = runGate({ remove: ["Promise.try"], userAgent: UA.safari });
    expect(textOf(mac.document, "main h1")).toEqual([
      EN.browserUpdate.titleNamed.replace("{browser}", () => "Safari 17.4"),
    ]);
    expect(linksOf(mac.document)).toEqual([helpLink("safari")]);
    expect(linksOf(mac.document)[0]?.[0]).toBe(EN.browserUpdate.updateMacos);
    const phone = runGate({ remove: ["Promise.try"], userAgent: UA.iphone });
    expect(textOf(phone.document, "main h1")).toEqual([
      EN.browserUpdate.titleNamed.replace("{browser}", () => "Safari 17.5"),
    ]);
    expect(linksOf(phone.document)).toEqual([helpLink("ios")]);
    expect(linksOf(phone.document)[0]?.[0]).toBe(EN.browserUpdate.updateIos);
    const edge = runGate({ remove: ["Promise.try"], userAgent: UA.edge });
    expect(edge.global[DETECTED_BROWSER_GLOBAL]).toEqual({
      id: "edge",
      label: "Edge 120",
    });
  });

  test("speaks the document's interface language, English when it has none", () => {
    const pageIn = (gate: string) => {
      const { document } = runGate({ gate, syntax: false });
      return [
        document.documentElement.getAttribute("lang"),
        document.documentElement.getAttribute("dir"),
        document.querySelector("main h1")?.textContent,
      ];
    };
    for (const [locale, shown, dir] of [
      ["cs", "cs", "ltr"],
      ["ar", "ar", "rtl"],
      ["pt-BR", "pt-BR", "ltr"],
      ["ja", "en", "ltr"],
    ] as const) {
      expect(pageIn(currentBrowserGate(locale))).toEqual([
        shown,
        dir,
        MESSAGES[shown]?.browserUpdate.title,
      ]);
    }
  });

  test("the shipped gate detects each floor API and probe on its own", () => {
    const shipped = currentBrowserGate();
    expect(runGate({ gate: shipped }).missing).toBeUndefined();
    for (const api of SHIPPED_APIS) {
      const { missing } = runGate({ gate: shipped, remove: [api] });
      // Removing an owner takes every API on it with it.
      const expected = SHIPPED_APIS.filter(
        (other) => other === api || other.startsWith(`${api}.`),
      );
      expect({ api, missing }).toEqual({ api, missing: expected });
    }
  });

  test("a browser that cannot parse the syntax probe is stopped", () => {
    for (const gate of [currentBrowserGate(), gateIn("en", { apis: [] })]) {
      const { document, missing, writes } = runGate({ gate, syntax: false });
      expect([missing, writes]).toEqual([
        [SYNTAX_PROBE_NAME],
        ["<plaintext hidden>"],
      ]);
      expect(document.querySelector("#app")).toBeNull();
    }
  });

  test("probes presence without running accessors, and a throwing step counts as present", () => {
    const apis = ["Probe.prototype.value", "Throwing.member"];
    expect(runGate({ gate: gateIn("en", { apis }) }).missing).toEqual(apis);
    const page = runGate({
      gate: `
        Probe = function () {};
        Object.defineProperty(Probe.prototype, "value", {
          get: function () { throw new Error("accessor ran"); },
        });
        Object.defineProperty(window, "Throwing", {
          get: function () { throw new Error("no access"); },
        });
        ${gateIn("en", { apis })}`,
    });
    expect(page.missing).toBeUndefined();
  });

  test("as the head script it shows the page in the body the parser makes", () => {
    const run = runGate({ remove: ["Promise.try"], withBody: false });
    expect(run.document.querySelector("body")).toBeNull();
    run.parsed();
    const { document } = run;
    expect(document.querySelectorAll("body")).toHaveLength(1);
    expect(document.body.dataset["browserGate"]).toBe("unsupported");
    expect(textOf(document, "main h1")).toEqual([EN.browserUpdate.title]);
    // The element the parser read the rest of the document into stays,
    // hidden, and the page sits beside it.
    const rest = document.querySelector("body > plaintext");
    expect(rest?.hasAttribute("hidden")).toBe(true);
    expect(rest?.nextElementSibling.tagName).toBe("MAIN");
  });

  test("the classifier's list holds only globals and static members", () => {
    expect(() =>
      renderBrowserGate({
        apis: FIXTURE_APIS,
        knownApis: ["Uint8Array.prototype.toHex"],
        locale: "en",
        messages: EN,
      }),
    ).toThrow("not a Global or static Owner.member");
    expect(() =>
      renderBrowserGate({
        apis: FIXTURE_APIS,
        knownApis: ["Iterator.prototype"],
        locale: "en",
        messages: EN,
      }),
    ).toThrow("not a Global or static Owner.member");
  });
});

describe("browser gate: public pages", () => {
  test("a banner says what and how in one line; the content stays and nothing stops", () => {
    const run = runGate({
      gate: gateIn("en", { mode: "banner" }),
      remove: ["Promise.try"],
      userAgent: UA.firefox,
    });
    expect(run.stops).toBe(0);
    expect(run.writes).toEqual([]);
    expect(run.missing).toEqual(["Promise.try"]);
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBe(true);
    const { document } = run;
    expect(document.querySelector("#app")?.textContent).toBe(
      "server-rendered app",
    );
    expect(document.documentElement.className).toBe("app-theme");
    const banner = document.querySelector('[data-browser-gate="unsupported"]');
    expect(banner?.parentElement?.tagName).toBe("BODY");
    expect(banner?.previousElementSibling).toBeNull();
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.textContent).toBe(
      EN.browserUpdate.titleNamed.replace("{browser}", () => "Firefox 128") +
        minimumsIn(EN.browserUpdate.minimums) +
        helpLink("firefox")[0],
    );
    expect(linksOf(document, "[data-browser-gate] a")).toEqual([
      helpLink("firefox"),
    ]);
  });
});

const noticeOf = (document: Window["document"]) =>
  document.querySelector(`#${BOOT_NOTICE_ID}`);

describe("browser gate: boot watchdog", () => {
  test("an app that hydrates is left alone, even after its own errors", () => {
    const run = runGate({});
    run.load();
    run.global[BOOTED_GLOBAL] = true;
    run.throwFrom(`${ORIGIN}/assets/app.js`, new TypeError("x is undefined"));
    run.elapse();
    expect(run.document.body.dataset["browserGate"]).toBeUndefined();
    expect(noticeOf(run.document)).toBeNull();
    expect(run.document.querySelector("#app")).not.toBeNull();
  });

  test("no boot by the deadline lays a reload bar over the page, which keeps its content", () => {
    const run = runGate({});
    run.load();
    expect(run.delays).toEqual([BOOT_DEADLINE_MS]);
    const title = run.document.title;
    run.elapse();
    const { document } = run;
    const notice = noticeOf(document);
    expect(notice?.getAttribute("role")).toBe("alert");
    expect(document.querySelector('[data-browser-gate="failed"]')).toBe(notice);
    expect(notice?.parentElement?.tagName).toBe("BODY");
    expect(textOf(document, `#${BOOT_NOTICE_ID} strong`)).toEqual([
      EN.bootFailed.title,
    ]);
    expect(textOf(document, `#${BOOT_NOTICE_ID} span`)).toEqual([
      EN.bootFailed.description,
    ]);
    expect(EN.bootFailed.description).toContain("another");
    expect(textOf(document, `#${BOOT_NOTICE_ID} button`)).toEqual([
      EN.browserUpdate.reload,
    ]);
    expect(linksOf(document, `#${BOOT_NOTICE_ID} a`)).toEqual([
      [EN.common.contactUs, `mailto:${CONTACT_EMAIL}`],
    ]);
    // Nothing of the page goes, and nothing stops the app from starting late.
    expect(document.querySelector("#app")?.textContent).toBe(
      "server-rendered app",
    );
    expect(document.body.dataset["browserGate"]).toBeUndefined();
    expect(document.documentElement.className).toBe("app-theme");
    expect(document.title).toBe(title);
    expect(run.stops).toBe(0);
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBeUndefined();
    const [reload] = notice?.querySelectorAll("button") ?? [];
    reload?.click();
    expect(run.reloads).toBe(1);
  });

  test("the bar shows once, and not for an app that started meanwhile", () => {
    const run = runGate({});
    run.load();
    run.throwFrom(`${ORIGIN}/assets/app.js`, new TypeError("boom"));
    run.elapse();
    run.throwFrom(`${ORIGIN}/assets/app.js`, new TypeError("boom again"));
    run.elapse();
    expect(run.document.querySelectorAll(`#${BOOT_NOTICE_ID}`)).toHaveLength(1);

    const late = runGate({});
    late.load();
    late.global[BOOTED_GLOBAL] = true;
    late.elapse();
    expect(noticeOf(late.document)).toBeNull();
  });

  test("an early error naming a built-in the browser lacks shows the update page at once", () => {
    const run = runGate({ remove: ["Uint8Array.fromBase64"] });
    run.load();
    run.throwFrom(
      `${ORIGIN}/assets/chunk.js`,
      new TypeError("Uint8Array.fromBase64 is not a function"),
    );
    expect(run.document.body.dataset["browserGate"]).toBe("unsupported");
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBe(true);
    expect(run.missing).toEqual([]);
  });

  test("the update page replaces the bar when a later error shows the browser's age", () => {
    const run = runGate({ remove: ["Uint8Array.fromBase64"] });
    run.load();
    run.elapse();
    expect(noticeOf(run.document)).not.toBeNull();
    run.throwFrom(
      `${ORIGIN}/assets/chunk.js`,
      new TypeError("Uint8Array.fromBase64 is not a function"),
    );
    expect(noticeOf(run.document)).toBeNull();
    expect(run.document.body.dataset["browserGate"]).toBe("unsupported");
    expect(run.document.querySelectorAll("main")).toHaveLength(1);
  });

  test("the same message in a browser that has the built-in is the app's own failure", () => {
    const run = runGate({});
    run.load();
    run.throwFrom(
      `${ORIGIN}/assets/chunk.js`,
      new TypeError("Uint8Array.fromBase64 is not a function"),
    );
    expect(noticeOf(run.document)).toBeNull();
    expect(run.delays).toEqual([BOOT_DEADLINE_MS, ERROR_SETTLE_MS]);
    run.elapse();
    expect(noticeOf(run.document)).not.toBeNull();
    expect(run.document.body.dataset["browserGate"]).toBeUndefined();
    expect(run.document.querySelector("#app")).not.toBeNull();
  });

  test("a method missing on some object is the app's own failure, even where the built-in of that name is missing too", () => {
    // A colour library's toHex in a browser without
    // Uint8Array.prototype.toHex, and an iterator helper no browser ships
    // yet: the message names no owner, so it cannot tell the browser's age.
    for (const message of [
      "color.toHex is not a function",
      "values.chunks is not a function",
      "values.windows is not a function. (In 'values.windows(2)', 'values.windows' is undefined)",
    ]) {
      const run = runGate({ remove: ["Uint8Array.prototype.toHex"] });
      run.load();
      run.throwFrom(`${ORIGIN}/assets/chunk.js`, new TypeError(message));
      run.elapse();
      expect({
        message,
        gate: run.document.body.dataset["browserGate"],
      }).toEqual({
        message,
        gate: undefined,
      });
      expect(noticeOf(run.document)).not.toBeNull();
      expect(run.document.querySelector("#app")).not.toBeNull();
    }
  });

  test("a syntax error in a browser that parsed the probe is the app's own failure", () => {
    const run = runGate({});
    run.throwFrom(
      `${ORIGIN}/assets/app.js`,
      new SyntaxError("Unexpected token"),
    );
    run.reject(new SyntaxError(`late\n    at ${ORIGIN}/assets/app.js:1:1`));
    expect(noticeOf(run.document)).toBeNull();
    run.load();
    run.elapse();
    expect(run.document.body.dataset["browserGate"]).toBeUndefined();
    expect(noticeOf(run.document)).not.toBeNull();
    expect(run.document.querySelector("#app")).not.toBeNull();
  });

  test("a rejection from the app's scripts counts; errors from elsewhere do not", () => {
    const foreign = runGate({});
    foreign.load();
    foreign.throwFrom(
      "chrome-extension://abc/content.js",
      new SyntaxError("Unexpected token"),
    );
    foreign.reject(new TypeError("no stack"));
    expect(foreign.delays).toEqual([BOOT_DEADLINE_MS]);
    foreign.global[BOOTED_GLOBAL] = true;
    foreign.elapse();
    expect(noticeOf(foreign.document)).toBeNull();

    const own = runGate({});
    own.load();
    const error = new TypeError("boom");
    error.stack = `TypeError: boom\n    at ${ORIGIN}/assets/app.js:1:1`;
    own.reject(error);
    own.elapse();
    expect(noticeOf(own.document)).not.toBeNull();
  });

  test("on a public page the bar keeps the content too", () => {
    const run = runGate({ gate: gateIn("en", { mode: "banner" }) });
    run.load();
    run.elapse();
    const notice = noticeOf(run.document);
    expect(notice?.textContent).toBe(
      EN.bootFailed.title +
        EN.bootFailed.description +
        EN.browserUpdate.reload +
        EN.common.contactUs,
    );
    expect(run.document.querySelector("#app")).not.toBeNull();
    expect(run.global[BOOT_STOPPED_GLOBAL]).toBeUndefined();
  });
});

describe("browser gate: error classifier", () => {
  const classifierOf = (run: ReturnType<typeof runGate>) => {
    const classifier = run.global[CLASSIFY_ERROR_GLOBAL];
    if (typeof classifier !== "function") {
      throw new TypeError("the gate set no classifier");
    }
    return (error: unknown): unknown =>
      Reflect.apply(classifier, undefined, [error]);
  };
  const lacking = () =>
    runGate({
      remove: [
        "Uint8Array.prototype.toBase64",
        "Uint8Array.prototype.toHex",
        "globalThis.Temporal",
        "Uint8Array.fromBase64",
      ],
    });
  const error = (name: string, message: string) => {
    const made = new Error(message);
    made.name = name;
    return made;
  };

  // Messages as V8, SpiderMonkey and JavaScriptCore word them.
  const SAYS_MISSING = [
    ["ReferenceError", "Temporal is not defined"],
    ["ReferenceError", "Can't find variable: Temporal"],
    ["TypeError", "Temporal is not a constructor"],
    ["TypeError", "Uint8Array.fromBase64 is not a function"],
    [
      "TypeError",
      "undefined is not a function (evaluating 'Uint8Array.fromBase64(s)')",
    ],
    [
      "TypeError",
      "Uint8Array.fromBase64 is not a function. (In 'Uint8Array.fromBase64(s)', 'Uint8Array.fromBase64' is undefined)",
    ],
    [
      "TypeError",
      "undefined is not a function (near '...Uint8Array.fromBase64...')",
    ],
  ] as const;

  // Shapes that name something else, or no missing API at all.
  const SAYS_OTHER = [
    ["ReferenceError", "TemporalPolyfill is not defined"],
    ["ReferenceError", "myTemporal is not defined"],
    ["TypeError", "x.Temporal is not a function"],
    // A prototype member's message never names its owner, so it may be any
    // object's method: these are the app's own errors in every browser.
    ["TypeError", "bytes.toBase64 is not a function"],
    [
      "TypeError",
      "bytes.toBase64 is not a function. (In 'bytes.toBase64()', 'bytes.toBase64' is undefined)",
    ],
    ["TypeError", "undefined is not a function (near '...bytes.toBase64...')"],
    ["TypeError", "color.toHex is not a function"],
    ["TypeError", "values.chunks is not a function"],
    ["TypeError", "bytes.toBase64Url is not a function"],
    ["TypeError", "toBase64 is not a function"],
    ["TypeError", "Cannot read properties of undefined (reading 'toBase64')"],
    [
      "TypeError",
      "undefined is not a function (near '...bytes.toBase64Url...')",
    ],
    ["TypeError", "codec.fromBase64 is not a function"],
    ["TypeError", "fromBase64 is not a function"],
    ["TypeError", "BigUint8Array.fromBase64 is not a function"],
    ["Error", "Temporal is not defined"],
    // JSON.parse and RegExp throw these in any browser.
    ["SyntaxError", `Unexpected token '<', "<!doctype "... is not valid JSON`],
    [
      "SyntaxError",
      "JSON.parse: unexpected character at line 1 column 1 of the JSON data",
    ],
    ["SyntaxError", "JSON Parse error: Unrecognized token '<'"],
    [
      "SyntaxError",
      "Invalid regular expression: /(?<a>)(?<a>)/: Duplicate capture group name",
    ],
    ["SyntaxError", "invalid regular expression flag x"],
    ["SyntaxError", "Invalid regular expression: unmatched parentheses"],
    ["SyntaxError", "Unexpected token"],
  ] as const;

  test("an error saying a built-in is missing, in a browser that lacks it, is the browser's age", () => {
    const classify = classifierOf(lacking());
    for (const [name, message] of SAYS_MISSING) {
      expect({ message, verdict: classify(error(name, message)) }).toEqual({
        message,
        verdict: "update",
      });
    }
  });

  test("the same messages in a browser that has the built-ins are the app's own", () => {
    const classify = classifierOf(runGate({}));
    for (const [name, message] of SAYS_MISSING) {
      expect({ message, verdict: classify(error(name, message)) }).toEqual({
        message,
        verdict: null,
      });
    }
  });

  test("other messages are never the browser's age, even in a browser that lacks the built-ins", () => {
    const classify = classifierOf(lacking());
    for (const [name, message] of SAYS_OTHER) {
      expect({ message, verdict: classify(error(name, message)) }).toEqual({
        message,
        verdict: null,
      });
    }
    expect(classify(new Error("network"))).toBeNull();
    expect(classify(undefined)).toBeNull();
    expect(classify("Temporal is not defined")).toBeNull();
  });

  test("errors this engine throws: a missing global or static is the browser's age; a method, JSON and RegExp errors are not", () => {
    const run = lacking();
    const classify = classifierOf(run);
    const thrown = (code: string) =>
      run.evaluate(
        `(function () { try { ${code}; } catch (error) { return error; } })()`,
      );
    expect(classify(thrown("new Uint8Array(1).toBase64()"))).toBeNull();
    expect(classify(thrown("Temporal.Now"))).toBe("update");
    expect(classify(thrown('Uint8Array.fromBase64("")'))).toBe("update");
    expect(classify(thrown('JSON.parse("<!doctype html>")'))).toBeNull();
    expect(classify(thrown('new RegExp("(")'))).toBeNull();
    expect(classify(thrown("undefined.x"))).toBeNull();

    const capable = runGate({});
    const capableThrown = (code: string) =>
      capable.evaluate(
        `(function () { try { ${code}; } catch (error) { return error; } })()`,
      );
    const classifyCapable = classifierOf(capable);
    expect(classifyCapable(capableThrown('JSON.parse("<")'))).toBeNull();
    expect(classifyCapable(capableThrown('new RegExp("[")'))).toBeNull();
    expect(classifyCapable(capableThrown("missingFunction()"))).toBeNull();
  });

  test("a missing floor API is the browser's age whatever the error says", () => {
    const run = runGate({});
    const classify = classifierOf(run);
    expect(classify(new SyntaxError("Unexpected token"))).toBeNull();
    run.evaluate("delete Math.sumPrecise");
    expect(classify(new SyntaxError("Unexpected token"))).toBe("update");
  });
});

test("the module the server inlines serves the gate the generator renders", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "browser-gate-"));
  try {
    const file = path.join(directory, "browser-gate.gen.ts");
    writeFileSync(file, renderBrowserGateModule());
    const generated: unknown = await import(file);
    const exported = (name: string): unknown =>
      typeof generated === "object" && generated !== null
        ? Reflect.get(generated, name)
        : undefined;
    const script = exported("browserGateScript");
    if (typeof script !== "function") {
      throw new TypeError("the module exports no browserGateScript");
    }
    const served = (locale: string, mode: GateMode): unknown =>
      Reflect.apply(script, undefined, [locale, mode]);
    for (const locale of [...Object.keys(MESSAGES), "ja"]) {
      for (const mode of GATE_MODES) {
        expect(served(locale, mode)).toBe(currentBrowserGate(locale, mode));
      }
    }
    expect(exported("BROWSER_SYNTAX_PROBE_SCRIPT")).toBe(SYNTAX_PROBE_SCRIPT);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
