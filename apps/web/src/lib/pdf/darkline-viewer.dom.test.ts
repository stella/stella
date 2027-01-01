import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createReader } from "./darkline-viewer";
import type { ViewerMessage, ViewerReply } from "./viewer-protocol";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
afterAll(async () => await unregisterDomEnvironment());

test("cancelling an export paint releases its caller before the worker replies", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  const terminate = mock(() => {});
  const paints = new Array<() => void>();
  const scales: (number | undefined)[] = [];
  class ReaderWorker extends EventTarget {
    terminate = terminate;
    postMessage({ id, request }: ViewerMessage) {
      const reply = (value: ViewerReply) => {
        this.dispatchEvent(
          new MessageEvent("message", { data: { id, reply: value } }),
        );
      };
      if (request.op === "open") {
        reply({ op: "open", count: 1, xfa: false, encrypted: false });
      } else if (request.op === "geometry") {
        reply({
          op: "geometry",
          geometry: {
            width: 100.01,
            height: 1000,
            matrix: new Float64Array([1, 0, 0, -1, 0, 1000]),
          },
        });
      } else if (request.op === "paint") {
        scales.push(request.scale);
        paints.push(() => reply({ op: "paint", pixels: new Uint8Array() }));
      } else if (request.op === "check") {
        reply({ op: "check", safe: true });
      }
    }
  }
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: ReaderWorker,
  });
  try {
    const loading = createReader()({ data: new ArrayBuffer(8) });
    const page = await (await loading.promise).getPage(1);
    const canvas = document.createElement("canvas");
    canvas.width = 201;
    canvas.height = 2000;
    const task = page.render({
      canvas,
      viewport: page.getViewport({ scale: 2 }),
      annotations: false,
    });
    expect(scales).toEqual([2]);
    task.cancel();
    expect(await rejectionOf(task.promise)).toMatchObject({
      name: "AbortError",
    });
    expect(terminate).not.toHaveBeenCalled();
    for (const finish of paints) {
      finish();
    }
    expect(await page.canMask()).toBe(true);
    await loading.destroy();
    expect(terminate).toHaveBeenCalledTimes(1);
  } finally {
    if (descriptor) {
      Object.defineProperty(globalThis, "Worker", descriptor);
    } else {
      Reflect.deleteProperty(globalThis, "Worker");
    }
  }
});
