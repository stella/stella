import { panic } from "better-result";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FLOOR_RAISING_FEATURES } from "../src/lib/browser-support/browser-floor";
import {
  BOOT_NOTICE_ID,
  BOOT_STOPPED_GLOBAL,
  BOOTED_GLOBAL,
  BROWSER_UPDATE_HELP,
  CLASSIFY_ERROR_GLOBAL,
  DETECTED_BROWSER_GLOBAL,
  GENERAL_BROWSER_HELP,
  minimumVersions,
} from "../src/lib/browser-support/browser-update";
import { BROWSER_API_PATH } from "../src/lib/browser-support/required-browser-features";
import { CONTACT_EMAIL } from "../src/lib/platform/contact";

// Generates src/boot/browser-gate.gen.ts: the two inline scripts every
// document runs first (apps/web/src/routes/__root.tsx renders them on the
// server).
//
// 1. The syntax probe, written in syntax no browser older than
//    SYNTAX_PROBE_FEATURES can parse. Such a browser never sets the flag.
// 2. The gate, in ES5 so any browser parses it. It probes the flag, the
//    floor-raising APIs (src/lib/browser-support/browser-floor.ts) and the floor probes
//    (src/lib/browser-support/floor-probes.gen.json, which
//    scripts/web-browser-api-check.ts derives from the build). In a browser
//    missing one it ends the document before any module script is parsed
//    and says, in the document's language, what is wrong (naming the browser when
//    the user agent tells it), why, and how to fix it: the pinned minimum
//    versions and the vendor's update help.
//
//    It then watches the boot: an error from the app's own scripts before the
//    app has hydrated, or no hydration 20 seconds after `load`, runs the
//    probes again. A missing API, or an error saying a built-in newer than
//    the floor (newer-builtins.gen.json) is missing in a browser that lacks
//    it, shows the update page. Anything else only lays a "something went
//    wrong, reload" bar over the page, which keeps its content; the app
//    removes the bar if it starts after all. Public pages (readable without
//    JavaScript) get a banner instead of the update page, and keep their
//    content. It never throws and replaces the page at most once.
//
//   bun scripts/browser-gate.ts --write   regenerate it (generate:messages runs this)
//   bun scripts/browser-gate.ts --check   fail when it is out of date

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));
export const BROWSER_GATE_MODULE_PATH = path.join(
  WEB_ROOT,
  "src/boot/browser-gate.gen.ts",
);
export const FLOOR_PROBES_PATH = path.join(
  WEB_ROOT,
  "src/lib/browser-support/floor-probes.gen.json",
);
export const NEWER_BUILTINS_PATH = path.join(
  WEB_ROOT,
  "src/lib/browser-support/newer-builtins.gen.json",
);
const NAMESPACES_DIR = path.join(WEB_ROOT, "src/i18n/namespaces");

/** The global the gate sets to the missing APIs when it stops the app. */
export const UNSUPPORTED_BROWSER_FLAG = "__stellaUnsupportedBrowser";
/** The global the syntax probe sets once it ran. */
export const SYNTAX_READY_FLAG = "__stellaSyntaxReady";
/** What the gate reports when the syntax probe did not run. */
export const SYNTAX_PROBE_NAME = "syntax";
/** How long after `load` an app that has not hydrated counts as failed. */
export const BOOT_DEADLINE_MS = 20_000;
/** How long after an early error the boot is judged, once loaded. */
export const ERROR_SETTLE_MS = 8000;

/**
 * The newest syntax the probe uses, as compat data paths. A browser that runs
 * the probe has each of them, so it is at least as new as their latest first
 * release in every engine: the cutoff below which the check need not probe an
 * API (scripts/web-browser-api-check.ts derives it from these paths). The
 * build target leaves all of them untransformed.
 */
export const SYNTAX_PROBE_FEATURES = [
  "javascript.builtins.RegExp.unicodeSets",
  "javascript.classes.private_class_fields_in",
  "javascript.operators.nullish_coalescing_assignment",
] as const;

export const SYNTAX_PROBE_SCRIPT = `(() => {
  class Probe {
    #field = 1;
    static has(value) {
      return #field in value;
    }
  }
  let ready = /[\\p{L}--\\p{N}]/v.test("a") && Probe.has(new Probe());
  ready ??= false;
  window.${SYNTAX_READY_FLAG} = ready;
})();`;

const BROWSER_UPDATE_KEYS = [
  "title",
  "titleNamed",
  "reason",
  "minimums",
  "updateBrowser",
  "updateMacos",
  "updateIos",
  "otherBrowser",
  "afterUpdate",
  "reload",
  "details",
  "missingFeatures",
] as const;
const BOOT_FAILED_KEYS = ["title", "description"] as const;
const COMMON_KEYS = ["contactUs"] as const;

export type GateMessages = {
  readonly browserUpdate: Readonly<
    Record<(typeof BROWSER_UPDATE_KEYS)[number], string>
  >;
  readonly bootFailed: Readonly<
    Record<(typeof BOOT_FAILED_KEYS)[number], string>
  >;
  readonly common: Readonly<Record<(typeof COMMON_KEYS)[number], string>>;
};

/** Pages readable without JavaScript keep their content: a banner instead. */
export type GateMode = "page" | "banner";
export const GATE_MODES = [
  "page",
  "banner",
] as const satisfies readonly GateMode[];

const RTL_LOCALES = new Set(["ar"]);
const FALLBACK_LOCALE = "en";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasTexts = <Key extends string>(
  messages: Readonly<Record<string, unknown>>,
  keys: readonly Key[],
): messages is Readonly<Record<Key, string>> =>
  keys.every((key) => typeof messages[key] === "string");

const readGroup = <Key extends string>(
  file: string,
  core: Record<string, unknown>,
  group: string,
  keys: readonly Key[],
): Readonly<Record<Key, string>> => {
  const messages = core[group];
  if (!isRecord(messages) || !hasTexts(messages, keys)) {
    const missing = keys.filter(
      (key) => !isRecord(messages) || typeof messages[key] !== "string",
    );
    return panic(
      `${file} has no ${missing.map((key) => `${group}.${key}`).join(", ")}; run i18n:check.`,
    );
  }
  return messages;
};

const readMessages = (locale: string): GateMessages => {
  const file = path.join(NAMESPACES_DIR, locale, "core.json");
  const core: unknown = JSON.parse(readFileSync(file, "utf-8"));
  if (!isRecord(core)) {
    return panic(`${file} is not a message catalog.`);
  }
  return {
    browserUpdate: readGroup(file, core, "browserUpdate", BROWSER_UPDATE_KEYS),
    bootFailed: readGroup(file, core, "bootFailed", BOOT_FAILED_KEYS),
    common: readGroup(file, core, "common", COMMON_KEYS),
  };
};

/** The gate's messages in every locale the web app ships, by locale. */
export const readGateMessages = (): Readonly<Record<string, GateMessages>> =>
  Object.fromEntries(
    readdirSync(NAMESPACES_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted()
      .map((locale) => [locale, readMessages(locale)]),
  );

const readNameList = (file: string): string[] => {
  const names: unknown = JSON.parse(readFileSync(file, "utf-8"));
  if (
    !Array.isArray(names) ||
    !names.every((name) => typeof name === "string")
  ) {
    return panic(
      `${file} is not a list of API names; regenerate it with \`bun scripts/web-browser-api-check.ts --write\` after a web build.`,
    );
  }
  return names.filter((name): name is string => typeof name === "string");
};

/** The committed floor probes (scripts/web-browser-api-check.ts --write). */
export const readFloorProbes = (): string[] => readNameList(FLOOR_PROBES_PATH);

/**
 * The committed built-ins newer than the floor, which the gate's error
 * classifier knows (scripts/web-browser-api-check.ts --write).
 */
export const readNewerBuiltins = (): string[] =>
  readNameList(NEWER_BUILTINS_PATH);

/** The APIs the gate probes: the floor-raising ones and the floor probes. */
export const gateApis = (probes: readonly string[]): string[] =>
  [
    ...new Set([...FLOOR_RAISING_FEATURES.map(({ api }) => api), ...probes]),
  ].toSorted();

// A script element's text ends at `</script`, and U+2028/U+2029 end a line
// in ES5 string literals.
const scriptJson = (value: unknown) =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

const fill = (text: string, values: Readonly<Record<string, string>>) =>
  text.replaceAll(/\{(\w+)\}/gu, (match, key: string) => values[key] ?? match);

// It ships in every document: drop indentation and whole-line comments. No
// string in it spans lines.
const compact = (script: string) =>
  script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"))
    .join("\n");

// The gate's code below its \`config\`: probes, display-only browser
// detection, the update and reload pages or banner, and the boot watchdog.
// ES5 throughout, so any browser parses it.
const GATE_BODY = compact(`
  var origin = location.protocol + "//" + location.host + "/";
  var FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  // null until something is shown; then "failed" (the reload notice, which
  // an update page may still replace) or "unsupported" (final).
  var state = null;
  var apiError = false;

  function missingApis() {
    var missing = [];
    if (w.${SYNTAX_READY_FLAG} !== true) {
      missing.push(${JSON.stringify(SYNTAX_PROBE_NAME)});
    }
    for (var i = 0; i < config.apis.length; i++) {
      // Read every step but the last; test the last with \`in\`, so no
      // accessor runs on a prototype. A step that throws counts as present.
      try {
        var path = config.apis[i].split(".");
        var value = w;
        for (var j = 0; j < path.length - 1 && value != null; j++) {
          value = value[path[j]];
        }
        if (
          value == null ||
          (typeof value !== "object" && typeof value !== "function") ||
          !(path[path.length - 1] in value)
        ) {
          missing.push(config.apis[i]);
        }
      } catch (error) {}
    }
    return missing;
  }

  // Display only: which browser to name and whose update help to link.
  // Whether the page shows at all is decided by the probes alone.
  function detect() {
    try {
      var ua = navigator.userAgent || "";
      var match;
      if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) {
        match = /Version\\/(\\d+(?:\\.\\d+)?)/.exec(ua) || /OS (\\d+)_(\\d+)/.exec(ua);
        return { id: "ios", label: match ? "Safari " + (match[2] ? match[1] + "." + match[2] : match[1]) : "Safari" };
      }
      if ((match = /Edg\\/(\\d+)/.exec(ua))) {
        return { id: "edge", label: "Edge " + match[1] };
      }
      if ((match = /Firefox\\/(\\d+)/.exec(ua))) {
        return { id: "firefox", label: "Firefox " + match[1] };
      }
      if ((match = /Chrome\\/(\\d+)/.exec(ua))) {
        return { id: "chrome", label: "Chrome " + match[1] };
      }
      if ((match = /Version\\/(\\d+(?:\\.\\d+)?).*Safari\\//.exec(ua))) {
        return { id: "safari", label: "Safari " + match[1] };
      }
    } catch (error) {}
    return null;
  }
  var browser = detect();
  w.${DETECTED_BROWSER_GLOBAL} = browser;

  function el(name, styles, textContent) {
    var node = doc.createElement(name);
    for (var key in styles) {
      node.style[key] = styles[key];
    }
    if (textContent) {
      node.appendChild(doc.createTextNode(textContent));
    }
    return node;
  }

  function link(entry) {
    // Inline styles throughout: the app's stylesheet, which the document can
    // load before or after the gate, resets links and buttons to plain text.
    var a = el("a", { color: "inherit", textDecoration: "underline" }, entry.text);
    a.setAttribute("href", entry.href);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    return a;
  }

  function helpLinks() {
    var ids = browser ? [browser.id] : config.general;
    var links = [];
    for (var i = 0; i < ids.length; i++) {
      links.push(link(config.help[ids[i]]));
    }
    return links;
  }

  function reloadButton() {
    var button = el("button", { font: "inherit", color: "inherit", background: "transparent", padding: "0.375rem 0.75rem", border: "1px solid", borderRadius: "0.375rem", cursor: "pointer" }, config.text.reload);
    button.setAttribute("type", "button");
    button.onclick = function () {
      location.reload();
    };
    return button;
  }

  function updateTitle() {
    return browser
      ? config.text.titleNamed.replace("{browser}", browser.label)
      : config.text.title;
  }

  function bodyOf() {
    var root = doc.documentElement;
    var body = doc.body;
    if (!body) {
      body = doc.createElement("body");
      root.appendChild(body);
    }
    return body;
  }

  // The whole page: for app pages, which have nothing to read without the app.
  function showPage(missing) {
    var root = doc.documentElement;
    root.setAttribute("lang", config.lang);
    root.setAttribute("dir", config.dir);
    root.className = "";
    // The browser's own page colours, light or dark as the system is.
    root.style.colorScheme = "light dark";
    var head = doc.head || root.insertBefore(doc.createElement("head"), root.firstChild);
    var viewport = doc.createElement("meta");
    viewport.setAttribute("name", "viewport");
    viewport.setAttribute("content", "width=device-width, initial-scale=1");
    head.appendChild(viewport);
    var body = bodyOf();
    // The page goes, but not the hidden element the parser reads the rest of
    // the document into (below): the update page goes beside it.
    var nodes = [];
    for (var n = body.firstChild; n; n = n.nextSibling) {
      if (n.nodeName !== "PLAINTEXT") {
        nodes.push(n);
      }
    }
    for (var k = 0; k < nodes.length; k++) {
      body.removeChild(nodes[k]);
    }
    body.setAttribute("data-browser-gate", "unsupported");
    body.style.margin = "0";
    body.style.fontFamily = FONT;
    body.style.lineHeight = "1.5";
    var main = el("main", { maxWidth: "36rem", padding: "4rem 1.5rem" });
    var paragraph = { margin: "0 0 1rem" };
    doc.title = updateTitle();
    main.appendChild(el("h1", { fontSize: "1.5rem", fontWeight: "600", margin: "0 0 0.75rem" }, updateTitle()));
    main.appendChild(el("p", paragraph, config.text.reason));
    main.appendChild(el("p", paragraph, config.text.minimums));
    var list = el("ul", { margin: "0 0 1rem", padding: "0", listStyle: "none" });
    var links = helpLinks();
    for (var i = 0; i < links.length; i++) {
      var item = el("li", { margin: "0 0 0.5rem" });
      item.appendChild(links[i]);
      list.appendChild(item);
    }
    main.appendChild(list);
    main.appendChild(el("p", paragraph, config.text.otherBrowser));
    main.appendChild(el("p", paragraph, config.text.afterUpdate));
    main.appendChild(reloadButton());
    if (missing.length > 0) {
      var details = el("details", { margin: "1.5rem 0 0", fontSize: "0.875rem" });
      details.appendChild(el("summary", { cursor: "pointer" }, config.text.details));
      details.appendChild(el("p", { margin: "0.5rem 0 0" }, config.text.missingFeatures.replace("{features}", missing.join(", "))));
      main.appendChild(details);
    }
    body.appendChild(main);
  }

  function whenBody(insert) {
    if (doc.body) {
      insert();
    } else {
      doc.addEventListener("DOMContentLoaded", insert);
    }
  }

  // One line above a page readable without the app; its content stays.
  function showBanner() {
    whenBody(function () {
      var body = bodyOf();
      // Above the page's own fixed chrome (a sidebar would cover it), opaque.
      var banner = el("div", { position: "relative", zIndex: "2147483647", background: "Canvas", color: "CanvasText", colorScheme: "light dark", padding: "0.75rem 1rem", borderBottom: "1px solid", fontFamily: FONT, fontSize: "0.875rem", lineHeight: "1.5", display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" });
      banner.setAttribute("role", "status");
      banner.setAttribute("data-browser-gate", "unsupported");
      banner.setAttribute("lang", config.lang);
      banner.setAttribute("dir", config.dir);
      banner.appendChild(el("strong", {}, updateTitle()));
      banner.appendChild(el("span", {}, config.text.minimums));
      var links = helpLinks();
      for (var i = 0; i < links.length; i++) {
        banner.appendChild(links[i]);
      }
      body.insertBefore(banner, body.firstChild);
    });
  }

  // The app did not start, for no reason the browser's age explains: a bar
  // over the page, which keeps whatever the server rendered. The app removes
  // it if it starts after all (markBooted).
  function showNotice() {
    whenBody(function () {
      if (w.${BOOTED_GLOBAL} === true || doc.getElementById(config.noticeId)) {
        return;
      }
      var bar = el("div", { position: "fixed", left: "0", right: "0", bottom: "0", zIndex: "2147483647", padding: "0.75rem 1rem", background: "Canvas", color: "CanvasText", colorScheme: "light dark", borderTop: "1px solid", fontFamily: FONT, fontSize: "0.875rem", lineHeight: "1.5", display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" });
      bar.id = config.noticeId;
      bar.setAttribute("role", "alert");
      bar.setAttribute("data-browser-gate", "failed");
      bar.setAttribute("lang", config.lang);
      bar.setAttribute("dir", config.dir);
      bar.appendChild(el("strong", {}, config.text.failedTitle));
      bar.appendChild(el("span", {}, config.text.failedDescription));
      bar.appendChild(reloadButton());
      bar.appendChild(link({ href: config.contact, text: config.text.contact }));
      bodyOf().appendChild(bar);
    });
  }

  function show(kind, missing) {
    if (state === "unsupported" || (kind === "failed" && state !== null)) {
      return;
    }
    state = kind;
    try {
      if (kind === "failed") {
        showNotice();
        return;
      }
      w.${BOOT_STOPPED_GLOBAL} = true;
      var notice = doc.getElementById(config.noticeId);
      if (notice && notice.parentNode) {
        notice.parentNode.removeChild(notice);
      }
      if (config.banner) {
        showBanner();
      } else {
        whenBody(function () {
          showPage(missing);
        });
      }
    } catch (error) {}
  }

  var missing = missingApis();
  if (missing.length > 0) {
    w.${UNSUPPORTED_BROWSER_FLAG} = missing;
    if (!config.banner) {
      // End the document here: the parser reads the rest of it, the app's
      // scripts with it, as the text of a hidden element, so none of it runs
      // or shows; the update page goes beside that element once the body
      // exists. Not window.stop(): Chromium never paints a document stopped
      // before its body, nor one whose stylesheet it cut off.
      try {
        doc.write("<plaintext hidden>");
      } catch (error) {}
    }
    show("unsupported", missing);
    return;
  }

  // Whether this browser lacks a built-in: Owner or a static Owner.member.
  function lacks(known) {
    try {
      var parts = known.split(".");
      var owner = w[parts[0]];
      if (owner == null) {
        return true;
      }
      return parts.length === 2 && !(parts[1] in owner);
    } catch (error) {
      return false;
    }
  }

  // Whether \`message\` says that \`known\` itself is missing, in the shapes
  // V8, SpiderMonkey and JavaScriptCore give: "X is not defined", "Can't find
  // variable: X", "a.b is not a function" (JavaScriptCore appends
  // "(In ...)"), and the older "undefined is not a function (near
  // '...a.b...')" or "(evaluating 'a.b()')". A static member counts only
  // when named with its owner; the list holds no prototype member, which an
  // engine names without its owner ("x.toHex is not a function"), as any
  // library's object can.
  function saysMissing(known, message) {
    var parts = known.split(".");
    var start = "(?:^|[^\\\\w$.])";
    if (parts.length === 1) {
      return new RegExp(start + parts[0] + " is not (?:defined|a function|a constructor)").test(message) ||
        message.indexOf("Can't find variable: " + parts[0]) !== -1;
    }
    var call = start + parts[0] + "\\\\." + parts[1];
    if (new RegExp(call + " is not a (?:function|constructor)").test(message)) {
      return true;
    }
    var near = /undefined is not a (?:function|constructor) \\((?:near '\\.\\.\\.(.*)\\.\\.\\.'|evaluating '(.*)')\\)/.exec(message);
    return near !== null && new RegExp(call + "(?![\\\\w$])").test(near[1] || near[2]);
  }

  // An error that means the browser is too old: it says a built-in newer
  // than the floor is missing, and this browser lacks it. Syntax errors do not
  // count here (JSON.parse and RegExp throw them in any browser); syntax this
  // browser cannot parse fails the syntax probe instead.
  function isApiError(error) {
    try {
      var name = error && error.name;
      if (name !== "TypeError" && name !== "ReferenceError") {
        return false;
      }
      var message = String(error.message);
      for (var i = 0; i < config.known.length; i++) {
        if (saysMissing(config.known[i], message) && lacks(config.known[i])) {
          return true;
        }
      }
    } catch (failure) {}
    return false;
  }

  // The app's route error boundary asks this after boot (isOutdatedBrowserError).
  w.${CLASSIFY_ERROR_GLOBAL} = function (error) {
    return missingApis().length > 0 || isApiError(error) ? "update" : null;
  };

  function judge() {
    if (state === "unsupported" || w.${BOOTED_GLOBAL} === true || doc.readyState !== "complete") {
      return;
    }
    var now = missingApis();
    if (now.length > 0 || apiError) {
      w.${UNSUPPORTED_BROWSER_FLAG} = now;
      show("unsupported", now);
    } else {
      show("failed", now);
    }
  }

  function early(error) {
    if (w.${BOOTED_GLOBAL} === true || state === "unsupported") {
      return;
    }
    if (isApiError(error)) {
      apiError = true;
      judge();
    }
    setTimeout(judge, ${ERROR_SETTLE_MS});
  }

  // Only the app's own scripts count: an extension's errors are not ours.
  w.addEventListener("error", function (event) {
    if (event && typeof event.filename === "string" && event.filename.indexOf(origin) === 0) {
      early(event.error || { name: "", message: String(event.message) });
    }
  });
  w.addEventListener("unhandledrejection", function (event) {
    var reason = event && event.reason;
    var stack = reason && reason.stack;
    if (typeof stack === "string" && stack.indexOf(origin) !== -1) {
      early(reason);
    }
  });
  w.addEventListener("load", function () {
    setTimeout(judge, ${BOOT_DEADLINE_MS});
  });
`);

// A global or a static member: what an error message names with its owner.
const KNOWN_BUILTIN =
  /^[A-Za-z][A-Za-z\d]*(?:\.(?!prototype$)[A-Za-z][A-Za-z\d]*)?$/u;

/** The gate for `apis` in `locale`, as a page or a banner. */
export const renderBrowserGate = ({
  apis,
  knownApis = [],
  locale,
  messages,
  mode = "page",
}: {
  apis: readonly string[];
  knownApis?: readonly string[];
  locale: string;
  messages: GateMessages;
  mode?: GateMode;
}): string => {
  const notKnowable = knownApis.filter((api) => !KNOWN_BUILTIN.test(api));
  if (notKnowable.length > 0) {
    return panic(
      `${notKnowable.join(", ")} not a Global or static Owner.member; the classifier cannot tell a missing prototype member from a library's own method, so regenerate newer-builtins.gen.json with \`bun scripts/web-browser-api-check.ts --write\`.`,
    );
  }
  const invalid = apis.filter((api) => !BROWSER_API_PATH.test(api));
  if (invalid.length > 0) {
    return panic(
      `${invalid.join(", ")} not a Global, Owner.member, Owner.prototype.member or singleton.member path; fix FLOOR_RAISING_FEATURES or regenerate the floor probes.`,
    );
  }
  const { browserUpdate: update, bootFailed, common } = messages;
  const text = {
    title: update.title,
    titleNamed: update.titleNamed,
    reason: update.reason,
    minimums: fill(update.minimums, minimumVersions("app")),
    otherBrowser: update.otherBrowser,
    afterUpdate: update.afterUpdate,
    reload: update.reload,
    details: update.details,
    missingFeatures: update.missingFeatures,
    failedTitle: bootFailed.title,
    failedDescription: bootFailed.description,
    contact: common.contactUs,
  };
  const help = Object.fromEntries(
    Object.entries(BROWSER_UPDATE_HELP).map(([id, entry]) => [
      id,
      {
        href: entry.href,
        text: fill(update[entry.message], { browser: entry.name }),
      },
    ]),
  );
  return compact(`(function () {
var w = window;
  var doc = document;
  var config = {
    apis: ${scriptJson(apis)},
    known: ${scriptJson(knownApis)},
    text: ${scriptJson(text)},
    help: ${scriptJson(help)},
    general: ${scriptJson(GENERAL_BROWSER_HELP)},
    contact: ${scriptJson(`mailto:${CONTACT_EMAIL}`)},
    noticeId: ${JSON.stringify(BOOT_NOTICE_ID)},
    lang: ${JSON.stringify(locale)},
    dir: ${JSON.stringify(RTL_LOCALES.has(locale) ? "rtl" : "ltr")},
    banner: ${mode === "banner" ? "true" : "false"}
  };
${GATE_BODY}
})();`);
};

const gateMessagesIn = (
  locale: string,
  catalogs: Readonly<Record<string, GateMessages>>,
) => {
  const messages = catalogs[locale] ?? catalogs[FALLBACK_LOCALE];
  if (messages === undefined) {
    return panic("The browser gate needs English messages as its fallback.");
  }
  return messages;
};

/** The gate in `locale` and `mode` for the current lists, probes and catalogs. */
export const currentBrowserGate = (
  locale = FALLBACK_LOCALE,
  mode: GateMode = "page",
): string => {
  const catalogs = readGateMessages();
  return renderBrowserGate({
    apis: gateApis(readFloorProbes()),
    knownApis: readNewerBuiltins(),
    locale: catalogs[locale] === undefined ? FALLBACK_LOCALE : locale,
    messages: gateMessagesIn(locale, catalogs),
    mode,
  });
};

/** The generated module: the syntax probe and the gate per locale and mode. */
export const renderBrowserGateModule = (): string => {
  const apis = gateApis(readFloorProbes());
  const knownApis = readNewerBuiltins();
  const catalogs = readGateMessages();
  const gates = Object.entries(catalogs).map(
    ([locale, messages]) =>
      `  ${JSON.stringify(locale)}: {\n${GATE_MODES.map(
        (mode) =>
          `    ${mode}: ${JSON.stringify(renderBrowserGate({ apis, knownApis, locale, messages, mode }))},`,
      ).join("\n")}\n  },`,
  );
  return `// Generated by apps/web/scripts/browser-gate.ts; do not edit.
// The server renders these inline, first in every document's <head>.

export const BROWSER_SYNTAX_PROBE_SCRIPT = ${JSON.stringify(SYNTAX_PROBE_SCRIPT)};

type GateMode = ${GATE_MODES.map((mode) => JSON.stringify(mode)).join(" | ")};

const BROWSER_GATE_SCRIPTS: Readonly<
  Record<string, Readonly<Record<GateMode, string>>>
> = {
${gates.join("\n")}
};

/**
 * The ES5 gate in \`locale\` (English for a locale the web app lacks): a page
 * for app routes, a banner for pages readable without JavaScript.
 */
export const browserGateScript = (locale: string, mode: GateMode): string =>
  (BROWSER_GATE_SCRIPTS[locale] ?? BROWSER_GATE_SCRIPTS[${JSON.stringify(FALLBACK_LOCALE)}])?.[mode] ?? "";
`;
};

const main = () => {
  const mode = process.argv[2];
  const module = renderBrowserGateModule();
  if (mode === "--write") {
    writeFileSync(BROWSER_GATE_MODULE_PATH, module);
    return;
  }
  if (mode !== "--check") {
    panic("usage: bun scripts/browser-gate.ts --write|--check");
  }
  if (readFileSync(BROWSER_GATE_MODULE_PATH, "utf-8") !== module) {
    console.error(
      "apps/web/src/boot/browser-gate.gen.ts is out of date; run `bun scripts/browser-gate.ts --write` in apps/web.",
    );
    process.exitCode = 1;
  }
};

if (import.meta.main) {
  main();
}
