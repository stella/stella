import { spyOn } from "bun:test";
import { equal, ok } from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";

// Resolve at click time. A blob created for a different link, or revoked
// before the browser consumes it, must not count as a download.
export const observeDownloads = () => {
  const clicks: {
    href: string;
    name: string;
    blob: ReturnType<typeof resolveObjectURL>;
  }[] = [];
  const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    function (this: HTMLAnchorElement) {
      clicks.push({
        href: this.href,
        name: this.download,
        blob: resolveObjectURL(this.href),
      });
    },
  );
  return {
    clicks,
    singleBlob(name: string) {
      const file = clicks.at(0);
      ok(file && clicks.length === 1, "Expected exactly one download");
      equal(file.name, name);
      ok(file.blob, JSON.stringify({ oracle: "document.download.live-blob" }));
      return file.blob;
    },
    [Symbol.dispose]: () => click.mockRestore(),
  };
};
