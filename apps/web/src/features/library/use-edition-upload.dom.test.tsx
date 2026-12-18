import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { renderHook, act, cleanup } = await import("@testing-library/react");
const { useEditionUpload } = await import("./use-edition-upload");
afterEach(() => cleanup());
afterAll(async () => {
  await unregisterDomEnvironment();
});

test.each(["unchanged", "label", "file", "retyped", "reopened", "failed"])(
  "an upload settles only its own draft (%s)",
  async (scenario) => {
    const { result } = renderHook(() => useEditionUpload());
    const work = { id: "work", title: "Book" };
    const file = new File(["one"], "source.docx");
    act(() => result.current.open(work));
    act(() => result.current.edit({ editionLabel: "First", sourceFile: file }));
    const original = result.current;
    const requests: unknown[] = [];
    const started = Promise.withResolvers<{
      onSuccess: () => void;
      onSettled: () => void;
    }>();
    const start: Parameters<typeof original.submit>[0] = (
      payload,
      callbacks,
    ) => {
      requests.push(payload);
      started.resolve(callbacks);
    };
    let done = Promise.resolve();
    act(() => {
      done = Promise.all([original.submit(start), original.submit(start)]).then(
        () => undefined,
      );
    });
    const callbacks = await started.promise;
    expect(requests).toEqual([{ workId: "work", trimmedLabel: "First", file }]);
    expect(result.current.pending).toBe(true);
    if (scenario === "label") {
      act(() => result.current.edit({ editionLabel: "Later" }));
    }
    if (scenario === "file") {
      act(() =>
        result.current.edit({ sourceFile: new File(["two"], "source.docx") }),
      );
    }
    if (scenario === "retyped") {
      act(() => {
        result.current.edit({ editionLabel: "Later" });
        result.current.edit({ editionLabel: "First" });
      });
    }
    if (scenario === "reopened") {
      act(() => {
        original.close();
        original.open(work);
      });
      act(() =>
        result.current.edit({ editionLabel: "First", sourceFile: file }),
      );
      act(() => original.edit({ editionLabel: "Stale picker" }));
      expect(result.current.draft?.editionLabel).toBe("First");
    }
    const latest = result.current.draft;
    if (scenario !== "unchanged" && scenario !== "failed") {
      expect(latest).not.toBe(original.draft);
    }
    await act(async () => {
      if (scenario !== "failed") {
        callbacks.onSuccess();
      }
      callbacks.onSettled();
      await done;
    });
    expect(result.current.pending).toBe(false);
    expect(result.current.draft).toBe(scenario === "unchanged" ? null : latest);
  },
);
