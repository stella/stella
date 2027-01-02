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
        if (window.safariRunnerHelps) {
          return new ImageData(new Uint8ClampedArray([255, 255, 255, 255]), 1, 1);
        }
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
    setTimeout(() => tell({ due: after, state: document.readyState, text: document.body ? document.body.innerText.length : 0 }), after);
  }
})();`;

/** Gives the page a white pixel where this Mac cannot read one. */
export const HELP = "window.safariRunnerHelps = true;";

/** Puts the recorder first in the page's head, under the page's own nonce. */
export const withRecorder = (policy, help = "") => {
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
          `${before.slice(0, end)}<script nonce="${nonce}">${help}${RECORDER}</script>${before.slice(end)}`,
          "latin1",
        ),
      );
    },
    flush(done) {
      done(null, placed ? undefined : Buffer.from(before, "latin1"));
    },
  });
};
