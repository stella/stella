import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { useMountEffect } from "@stll/ui/effects";

import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { createRootCaughtErrorHandler } =
  await import("@/lib/analytics/root-caught-error");
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { LazyPart } = await import("./lazy-part");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("a parent update keeps the fallback mounted and reports a failed part once", async () => {
  const load = mock(async () => ({
    default: () => <div>{englishMessages.common.done}</div>,
  }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const captureError = mock(() => undefined);
  const mounted = mock(() => undefined);
  const Failure = ({ retry }: { retry: () => void }) => {
    useMountEffect(mounted);
    return (
      <button type="button" onClick={retry}>
        {englishMessages.common.retry}
      </button>
    );
  };
  const page = (label: string) => (
    <>
      <textarea dir="ltr" aria-label={label} />
      <LazyPart
        load={load}
        props={{}}
        failure={(retry) => <Failure retry={retry} />}
      />
    </>
  );
  const frame = render(page("Draft"), {
    onCaughtError: createRootCaughtErrorHandler(() => ({ captureError })),
  });
  const editor = frame.getByRole("textbox");
  fireEvent.input(editor, { target: { value: "Unsaved draft" } });
  const retry = await frame.findByRole("button");
  frame.rerender(page("Edited"));
  expect(mounted).toHaveBeenCalledTimes(1);
  expect(captureError).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  await frame.findByText(englishMessages.common.done);
  expect(load).toHaveBeenCalledTimes(2);
  expect(frame.getByDisplayValue("Unsaved draft")).toBe(editor);
});

test("a loaded part remounts immediately with fresh props and focus", async () => {
  const load = mock(async () => ({
    default: ({ label }: { label: string }) => (
      <textarea dir="ltr" autoFocus aria-label={label} />
    ),
  }));
  const open = (label: string) => (
    <LazyPart
      load={load}
      props={{ label }}
      pending={<span>{englishMessages.common.loading}</span>}
      failure={() => null}
    />
  );
  const first = render(open("First"));
  await first.findByLabelText("First");
  first.unmount();
  const next = render(open("Next"));
  expect(next.queryByText(englishMessages.common.loading)).toBeNull();
  expect(document.activeElement === next.getByLabelText("Next")).toBe(true);
  expect(load).toHaveBeenCalledTimes(1);
});

test("a failed import stays local and a new mount loads the same file again", async () => {
  const load = mock(async () => ({
    default: () => <div>{englishMessages.common.done}</div>,
  }));
  load.mockRejectedValueOnce(
    new TypeError("Failed to fetch dynamically imported module"),
  );
  const part = (
    <LazyPart
      load={load}
      props={{}}
      failure={() => <span>{englishMessages.common.retry}</span>}
    />
  );
  const first = render(part);
  await first.findByText(englishMessages.common.retry);
  const second = render(part);
  await second.findByText(englishMessages.common.done);
  expect(first.getByText(englishMessages.common.retry)).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});
