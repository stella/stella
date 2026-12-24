import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { fitStaticDialog } from "../src/mainview/static-dialog-fit.js";

beforeEach(() => {
  GlobalRegistrator.register({ url: "http://localhost/" });
});
afterEach(async () => {
  await GlobalRegistrator.unregister();
});

const nextFrame = async () =>
  await new Promise<number>((resolve) => {
    requestAnimationFrame(resolve);
  });

const mountDialog = () => {
  const fonts = Promise.withResolvers<undefined>();
  Object.defineProperty(document, "fonts", {
    value: { load: async () => await fonts.promise },
  });
  Object.defineProperty(screen, "availWidth", { value: 1280 });
  Object.defineProperty(screen, "availHeight", { value: 1024 });
  const dialog = document.createElement("div");
  dialog.className = "dialog";
  let height = 200;
  dialog.getBoundingClientRect = () => new DOMRect(0, 0, 420, height);
  document.body.append(dialog);

  const first = Promise.withResolvers<{
    maxWidth: number;
    maxHeight: number;
  }>();
  const sizes: { width: number; height: number }[] = [];
  fitStaticDialog(async (size) => {
    sizes.push(size);
    return sizes.length === 1 ? await first.promise : null;
  });

  return {
    sizes,
    fitted: () => "fitted" in dialog.dataset,
    loadFonts: () => {
      height = 240;
      fonts.resolve(undefined);
    },
    finishResize: () => first.resolve({ maxWidth: 380, maxHeight: 720 }),
  };
};

test("a dialog shows once the window has the size of its final typeface", async () => {
  const dialog = mountDialog();
  await nextFrame();
  expect(dialog.fitted()).toBe(false);
  dialog.loadFonts();
  await nextFrame();
  await nextFrame();
  expect(dialog.fitted()).toBe(false);
  expect(dialog.sizes).toEqual([{ width: 420, height: 200 }]);
  dialog.finishResize();
  await nextFrame();
  await nextFrame();
  expect(dialog.fitted()).toBe(true);
  expect(dialog.sizes).toEqual([
    { width: 420, height: 200 },
    { width: 380, height: 240 },
  ]);
});

test.each(["before", "after"])(
  "a font change %s pagehide cannot restart a pending resize after disposal",
  async (timing) => {
    const dialog = mountDialog();
    await nextFrame();
    expect(dialog.sizes).toHaveLength(1);
    if (timing === "before") {
      dialog.loadFonts();
      await nextFrame();
      await nextFrame();
    }
    window.dispatchEvent(new Event("pagehide"));
    dialog.finishResize();
    if (timing === "after") {
      dialog.loadFonts();
    }
    await nextFrame();
    await nextFrame();
    expect(dialog.sizes).toEqual([{ width: 420, height: 200 }]);
  },
);
