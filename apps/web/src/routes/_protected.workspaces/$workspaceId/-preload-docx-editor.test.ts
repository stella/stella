import { expect, mock, test } from "bun:test";

import { createDocxEditorPreloader } from "./-preload-docx-editor";

test("preloadDocxEditor loads editor and AI overlay chunks at most once while healthy", async () => {
  const loadEditorHost = mock(async () => await Promise.resolve({}));
  const loadAiOverlay = mock(async () => await Promise.resolve({}));
  const onError = mock(() => undefined);
  const preload = createDocxEditorPreloader({
    loadEditorHost,
    loadAiOverlay,
    onError,
  });

  await Promise.all([preload(), preload()]);

  expect(loadEditorHost).toHaveBeenCalledTimes(1);
  expect(loadAiOverlay).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
});

test("preloadDocxEditor reports transient failures and allows a subsequent retry", async () => {
  let attempt = 0;
  const failure = new Error("offline");
  const loadEditorHost = mock(async () => {
    attempt += 1;
    if (attempt === 1) {
      return await Promise.reject(failure);
    }
    return {};
  });
  const loadAiOverlay = mock(async () => await Promise.resolve({}));
  const onError = mock((_error: unknown) => undefined);
  const preload = createDocxEditorPreloader({
    loadEditorHost,
    loadAiOverlay,
    onError,
  });

  await preload();
  await preload();

  expect(onError).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledWith(failure);
  expect(loadEditorHost).toHaveBeenCalledTimes(2);
  expect(loadAiOverlay).toHaveBeenCalledTimes(2);
});
