import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { act, cleanup, renderHook } = await import("@testing-library/react");
const { useDocxEditorMode } =
  await import("@/components/docx/use-docx-editor-mode");

const { IntlProvider } = await import("use-intl");
const { folioMessageLoaders, loadLocaleMessages } =
  await import("@/i18n/i18n-store");
const { stellaToast } = await import("@stll/ui/toast");
const messages = await loadLocaleMessages("en");
const { UI_LOCALES } = await import("@stll/locales");

test.each(UI_LOCALES)(
  "the %s app catalog includes review guidance from the editor",
  async (locale) => {
    const app = await loadLocaleMessages(locale);
    const editor = await folioMessageLoaders[locale]();
    expect(app.folio).toMatchObject({
      readOnlyReason: editor.folio["readOnlyReason"],
    });
  },
);
const wrapper = ({ children }: { children: ReactNode }) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    {children}
  </IntlProvider>
);

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the picked mode holds while the lock stays, and starts over as editing when it changes", () => {
  const renders: string[] = [];
  const { result, rerender } = renderHook(
    ({ isUnlocked }: { isUnlocked: boolean }) => {
      const mode = useDocxEditorMode(isUnlocked, () => {});
      renders.push(mode.editorMode);
      return mode;
    },
    { initialProps: { isUnlocked: true }, wrapper },
  );

  act(() => {
    result.current.handleEditorModeChange("suggesting");
  });
  rerender({ isUnlocked: true });
  expect(result.current.editorMode).toBe("suggesting");

  // Folio's own viewing mode is never kept.
  act(() => {
    result.current.handleEditorModeChange("viewing");
  });
  expect(result.current.editorMode).toBe("suggesting");

  renders.length = 0;
  rerender({ isUnlocked: false });
  // The reset lands in the render that sees the lock: the stale mode is
  // never rendered.
  expect(renders.length).toBeGreaterThan(0);
  expect(new Set(renders)).toEqual(new Set(["editing"]));

  rerender({ isUnlocked: true });
  expect(result.current.editorMode).toBe("editing");
});

test("review-only attempts explain how to edit without retrying the file lock", () => {
  const requestUnlock = mock(() => {});
  const toast = jest.spyOn(stellaToast, "info").mockReturnValue("review");
  try {
    const { result } = renderHook(
      () => useDocxEditorMode(true, requestUnlock),
      { wrapper },
    );
    result.current.handleReadonlyEditAttempt("review-display-mode");
    expect(toast).toHaveBeenCalledWith("Switch to All Markup to edit");
    expect(requestUnlock).not.toHaveBeenCalled();
    result.current.handleReadonlyEditAttempt("viewing-mode");
    expect(requestUnlock).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
  } finally {
    toast.mockRestore();
  }
});
