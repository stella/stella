import { expect, mock, test } from "bun:test";

import { createDocxEditorPreloader } from "./preload-docx-editor";

test("preloadDocxEditor loads editor and AI overlay chunks at most once while healthy", async () => {
  const loadEditorHost = mock(async () => await Promise.resolve({}));
  const loadAiOverlay = mock(async () => await Promise.resolve({}));
  const preload = createDocxEditorPreloader({ loadEditorHost, loadAiOverlay });

  await Promise.all([preload(), preload()]);

  expect(loadEditorHost).toHaveBeenCalledTimes(1);
  expect(loadAiOverlay).toHaveBeenCalledTimes(1);
});

test("preloadDocxEditor allows a retry after a transient chunk load failure", async () => {
  let attempt = 0;
  const loadEditorHost = mock(async () => {
    attempt += 1;
    if (attempt === 1) {
      return await Promise.reject(new Error("offline"));
    }
    return {};
  });
  const loadAiOverlay = mock(async () => await Promise.resolve({}));
  const preload = createDocxEditorPreloader({ loadEditorHost, loadAiOverlay });

  await preload();
  await preload();

  expect(loadEditorHost).toHaveBeenCalledTimes(2);
  expect(loadAiOverlay).toHaveBeenCalledTimes(2);
});
