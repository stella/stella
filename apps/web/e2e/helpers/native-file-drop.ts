import type { Page } from "@playwright/test";

/** Two frames, enough for a view to redraw in answer to the last event. */
export const nextFrames = async (page: Page) =>
  await page.evaluate(
    async () =>
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );

type DragData = {
  dragOperationsMask: number;
  files: string[];
  items: never[];
};

/**
 * Drops files or whole folders from disk on a point of the page, as a person
 * drags them in from the file manager.
 */
export const dropNativeFiles = async (
  page: Page,
  point: { x: number; y: number },
  data: DragData,
) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragEnter",
    ...point,
    data,
  });
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragOver",
    ...point,
    data,
  });
  // Drop targets are resolved on dragenter and dragover. A drop zone that
  // re-registers mid-drag (the Files view re-renders when its listing
  // arrives) is found only by a later dragover; a real drag sends dragover
  // continuously, so let two frames pass and hover again before dropping.
  await nextFrames(page);
  await cdp.send("Input.dispatchDragEvent", {
    type: "dragOver",
    ...point,
    data,
  });
  await cdp.send("Input.dispatchDragEvent", { type: "drop", ...point, data });
};

type StoredUploadsOptions = {
  count: number;
  timeout: number;
};

/**
 * Waits until the page has the answer that each of `count` uploads is stored.
 * The server lists a file shortly before that answer arrives, so a listing
 * alone does not show that the upload has ended. Start it before the drop.
 */
export const waitForStoredUploads = async (
  page: Page,
  { count, timeout }: StoredUploadsOptions,
) => {
  let stored = 0;
  await page.waitForResponse(
    (response) => {
      if (
        response.ok() &&
        response.request().method() === "POST" &&
        /^\/v1\/uploads\/[^/]+\/[^/]+\/finalize\/?$/u.test(
          new URL(response.url()).pathname,
        )
      ) {
        stored += 1;
      }
      return stored === count;
    },
    { timeout },
  );
};
