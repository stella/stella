// A script for the page that tells which functions run while it is busy.
// It wraps built-ins that busy code keeps calling and, at most once a second,
// sends the calls that led there; a busy page still gets a request out.
import { Transform } from "node:stream";

export const RECORDER = `(() => {
  const clock = performance.now.bind(performance);
  const send = navigator.sendBeacon.bind(navigator);
  const text = JSON.stringify;
  const counts = {};
  let calls = 0;
  let told = 0;
  let last = clock();
  Error.stackTraceLimit = 60;
  const tell = (what) => {
    told += 1;
    send("/safari-runner/note", text({ at: Math.round(clock()), path: location.pathname, counts, ...what }));
  };
  const wrap = (owner, name, label) => {
    const original = owner[name];
    if (typeof original !== "function") {
      return;
    }
    Object.defineProperty(owner, name, { configurable: true, writable: true, value: function (...args) {
      counts[label] = (counts[label] || 0) + 1;
      calls += 1;
      if (told < 14 && (calls & 255) === 0 && clock() - last > 1000) {
        last = clock();
        tell({ in: label, stack: new Error().stack });
      }
      return new.target ? Reflect.construct(original, args, new.target) : Reflect.apply(original, this, args);
    } });
  };
  wrap(Map.prototype, "get", "Map.get");
  wrap(Map.prototype, "set", "Map.set");
  wrap(Set.prototype, "has", "Set.has");
  wrap(WeakMap.prototype, "get", "WeakMap.get");
  wrap(Array.prototype, "push", "push");
  wrap(Array.prototype, "map", "map");
  wrap(Array.prototype, "filter", "filter");
  wrap(Array.prototype, "slice", "slice");
  wrap(Object, "keys", "Object.keys");
  wrap(Object, "is", "Object.is");
  wrap(Object, "assign", "Object.assign");
  wrap(String.prototype, "split", "split");
  wrap(String.prototype, "slice", "String.slice");
  wrap(RegExp.prototype, "exec", "exec");
  wrap(Promise.prototype, "then", "then");
  if (window.Document) {
    wrap(Document.prototype, "createElement", "createElement");
    wrap(Node.prototype, "insertBefore", "insertBefore");
    wrap(Node.prototype, "appendChild", "appendChild");
    wrap(Node.prototype, "removeChild", "removeChild");
    wrap(Element.prototype, "setAttribute", "setAttribute");
    wrap(Element.prototype, "getBoundingClientRect", "getBoundingClientRect");
    wrap(HTMLCanvasElement.prototype, "getContext", "getContext");
    wrap(window, "getComputedStyle", "getComputedStyle");
    wrap(History.prototype, "replaceState", "replaceState");
  }
  if (window.CanvasRenderingContext2D) {
    const read = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function (...args) {
      try {
        const image = read.apply(this, args);
        counts["read a pixel"] = (counts["read a pixel"] || 0) + 1;
        return image;
      } catch (error) {
        const label = "no pixel: " + error.name + " " + error.message;
        counts[label] = (counts[label] || 0) + 1;
        throw error;
      }
    };
  }
  window.matchMedia && matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    counts["scheme changed"] = (counts["scheme changed"] || 0) + 1;
  });
  addEventListener("error", (event) => tell({ error: String(event.message).slice(0, 300) }));
  addEventListener("unhandledrejection", (event) => tell({ refused: String(event.reason).slice(0, 300) }));
  for (const after of [1000, 3000, 8000, 15000]) {
    setTimeout(() => tell({ due: after, state: document.readyState, text: document.body ? document.body.innerText.length : 0, form: (document.body ? document.body.innerText : "").includes("SSO"), tint: document.querySelector("meta[data-active-theme-color]")?.content ?? "none", named: [...document.querySelectorAll("meta[name=theme-color]")].map((meta) => meta.content + (meta.media ? " if " + meta.media : "")), body: document.body ? getComputedStyle(document.body).backgroundColor : "none", dark: matchMedia("(prefers-color-scheme: dark)").matches, transitionsOff: [...document.querySelectorAll("style")].filter((style) => style.textContent.includes("transition: none !important")).length }), after);
  }
})();`;

/**
 * Answers the page's read of a single pixel in white where this Mac gives
 * none. Every larger read keeps the answer of the machine. Also tells once the
 * made-up long document is on the page, and presses its Print.
 */
export const HELP = `(() => {
  const read = CanvasRenderingContext2D.prototype.getImageData;
  window.safariRunnerHelped = 0;
  CanvasRenderingContext2D.prototype.getImageData = function (...args) {
    try {
      return read.apply(this, args);
    } catch (error) {
      if (args[2] !== 1 || args[3] !== 1) {
        throw error;
      }
      window.safariRunnerHelped += 1;
      return new ImageData(new Uint8ClampedArray([255, 255, 255, 255]), 1, 1);
    }
  };
  window.safariRunnerErrors = 0;
  addEventListener("error", () => { window.safariRunnerErrors += 1; });
  const look = setInterval(() => {
    const open = (document.body?.innerText ?? "").includes("Article 1 (test document");
    if (open) {
      clearInterval(look);
      navigator.sendBeacon("/safari-runner/note", JSON.stringify({ documentOpen: true }));
    }
  }, 2000);
  // Presses the document's own Print once, as a mouse would.
  const visible = (node) => node.getBoundingClientRect().width > 0;
  const press = (what, node) => {
    navigator.sendBeacon("/safari-runner/note", JSON.stringify({ pressed: what }));
    for (const [Kind, type] of [[PointerEvent, "pointerdown"], [MouseEvent, "mousedown"], [PointerEvent, "pointerup"], [MouseEvent, "mouseup"], [MouseEvent, "click"]]) {
      node.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, button: 0, detail: 1, pointerType: "mouse" }));
    }
  };
  let next = window.safariRunnerLeavesKeys ? "none" : "actions";
  // The document's own shortcut acts only on a key pressed inside the editor.
  if (window.safariRunnerLeavesKeys) {
    const place = setInterval(() => {
      const editor = document.querySelector(".ProseMirror");
      if (!editor || !(document.body?.innerText ?? "").includes("Article 1 (test document")) return;
      if (!editor.isContentEditable) editor.tabIndex = -1;
      editor.focus({ preventScroll: true });
      if (!editor.contains(document.activeElement)) return;
      clearInterval(place);
      tell({ focus: "in the editor", editable: editor.isContentEditable, page: document.hasFocus() });
    }, 1000);
    addEventListener("keydown", (event) => {
      if (event.key !== "p") return;
      tell({ key: "p", command: event.metaKey, trusted: event.isTrusted, inEditor: document.querySelector(".ProseMirror")?.contains(event.target) ?? false, taken: event.defaultPrevented });
    });
  }
  setInterval(() => {
    if (!(document.body?.innerText ?? "").includes("Article 1 (test document")) return;
    const node = next === "actions"
      ? [...document.querySelectorAll('button[aria-label="Document actions"]')].find(visible)
      : next === "print" && [...document.querySelectorAll('[role="menuitem"]')].find((item) => item.innerText.trim() === "Print");
    if (!node) return;
    if (next === "actions") {
      next = "print";
      press("actions", node);
      return;
    }
    next = "done";
    tell({ waits: "for a key" });
    // The system's next key becomes the press, so a person's press is behind it.
    for (const type of ["keydown", "keypress", "keyup"]) {
      addEventListener(type, (event) => {
        if (!event.isTrusted) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (type === "keydown" && next === "done") {
          next = "pressed";
          press("print", node);
        }
      }, true);
    }
  }, 2000);
  const tell = (what) => navigator.sendBeacon("/safari-runner/note", JSON.stringify({ at: Math.round(performance.now()), ...what }));
  const fetchNow = window.fetch;
  window.fetch = async (...args) => {
    const path = String(args[0]?.url ?? args[0]);
    const answer = await fetchNow.apply(window, args);
    if (path.includes("/print-pdf/")) tell({ printPdf: answer.status, type: answer.headers.get("content-type") });
    return answer;
  };
  const windowOf = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
  Object.defineProperty(HTMLIFrameElement.prototype, "contentWindow", { ...windowOf, get() {
    const own = windowOf.get.call(this);
    if (!own || !this.src.startsWith("blob:")) return own;
    // The app uses two things of this window; each is noted as it happens.
    const step = (name, run) => {
      try { const value = run(); tell({ [name]: "done", value: String(value) }); return value; }
      catch (error) { tell({ [name]: "throws " + error }); throw error; }
    };
    tell({ frame: "window asked for", active: navigator.userActivation?.isActive });
    try { step("its document", () => own.document.contentType); } catch {}
    return {
      addEventListener: (type, run, options) => step("addEventListener", () => own.addEventListener(type, (event) => { tell({ print: type }); run(event); }, options)),
      print: () => step("print()", () => own.print()),
    };
  } });
  addEventListener("error", (event) => tell({ error: event.message }));
  addEventListener("unhandledrejection", (event) => tell({ error: String(event.reason).slice(0, 200) }));
  addEventListener("securitypolicyviolation", (event) => tell({ refused: event.effectiveDirective, what: event.blockedURI.slice(0, 60) }));
  new MutationObserver((changes) => {
    for (const { addedNodes } of changes) for (const node of addedNodes) if (node instanceof HTMLIFrameElement) {
      tell({ frame: "added", hidden: node.style.display });
      for (const type of ["load", "error"]) node.addEventListener(type, () => tell({ frame: type }));
      if (!node.src) for (const type of ["beforeprint", "afterprint"]) node.contentWindow?.addEventListener(type, () => tell({ print: type, sheets: node.contentDocument.querySelectorAll(".layout-page").length, sheetHeight: node.contentDocument.querySelector(".layout-page")?.getBoundingClientRect().height }));
    }
  }).observe(document, { childList: true, subtree: true });
  let said = "";
  setInterval(() => {
    const words = [...document.querySelectorAll('[role="alert"], [role="alertdialog"], [role="status"], [role="dialog"], [data-slot^="toast"]')].map((node) => node.innerText.trim()).filter(Boolean).join(" | ").slice(0, 400);
    if (words !== said) tell({ says: words });
    said = words;
  }, 500);
})();`;

/** Puts scripts first in the page's head, under the page's own nonce. */
export const withScripts = (policy, scripts) => {
  const nonce = /'nonce-([^']+)'/u.exec(policy ?? "")?.[1] ?? "";
  let before = "";
  let placed = false;
  return new Transform({
    transform(chunk, _encoding, done) {
      if (placed) {
        done(null, chunk);
        return;
      }
      before += chunk.toString("latin1");
      const head = /<head[^>]*>/u.exec(before);
      if (head === null) {
        done();
        return;
      }
      placed = true;
      const end = head.index + head[0].length;
      done(
        null,
        Buffer.from(
          `${before.slice(0, end)}<script nonce="${nonce}">${scripts}</script>${before.slice(end)}`,
          "latin1",
        ),
      );
    },
    flush(done) {
      done(null, placed ? undefined : Buffer.from(before, "latin1"));
    },
  });
};
