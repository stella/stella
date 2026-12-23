import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { useRef } = await import("react");
const { IntlProvider } = await import("use-intl");
const { useExternalSyncEffect } = await import("@stll/ui/effects");
const { FileTreeRootDrop } =
  await import("@/components/file-tree/file-tree-root-drop");
const { draggable } = await import("@/lib/drag-and-drop/element-registration");
const { FILESYSTEM_FOOTER_ROW_HEIGHT_CLASS } =
  await import("@/routes/_protected.workspaces/$workspaceId/-components/filesystem/tree-view.pending");

const DRAG_TYPE = "test-tree-row";
const NESTED_LABEL = "nested.md";
const ADD_LABEL = "+ Add";

const NestedRow = () => {
  const ref = useRef<HTMLDivElement>(null);
  useExternalSyncEffect(() => {
    const element = ref.current;
    if (!element) {
      return undefined;
    }
    return draggable({
      element,
      getInitialData: () => ({
        type: DRAG_TYPE,
        id: "child-1",
        ids: ["child-1"],
        parentId: "folder-1",
      }),
    });
  }, []);
  return (
    <div data-testid="nested-row" ref={ref}>
      {NESTED_LABEL}
    </div>
  );
};

const dispatchDrag = (type: string, element: Element) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    dataTransfer: {
      value: {
        types: [],
        items: [],
        files: [],
        getData: () => "",
        setData: () => undefined,
        setDragImage: () => undefined,
        dropEffect: "none",
        effectAllowed: "all",
      },
    },
    clientX: { value: 1 },
    clientY: { value: 1 },
  });
  act(() => {
    element.dispatchEvent(event);
  });
};

const Harness = ({
  children,
  className,
  enabled = true,
  onMove,
}: {
  children: ReactNode;
  className?: string | undefined;
  enabled?: boolean | undefined;
  onMove: (ids: string[], folderId: null) => void;
}) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <NestedRow />
    <FileTreeRootDrop
      className={className}
      dragType={DRAG_TYPE}
      enabled={enabled}
      onMove={onMove}
    >
      {children}
    </FileTreeRootDrop>
  </IntlProvider>
);

afterEach(() => {
  cleanup();
});

afterAll(() => {
  unregisterDomEnvironment();
});

describe("FileTreeRootDrop", () => {
  test("resets its overlay when disabled during a drag, refuses stale drops, and marks underlying controls inert", async () => {
    const onMove = mock(() => undefined);
    const { container, rerender } = render(
      <Harness enabled onMove={onMove}>
        <button type="button">{ADD_LABEL}</button>
      </Harness>,
    );

    const source = screen.getByTestId("nested-row");
    const addButton = screen.getByRole("button", { name: ADD_LABEL });
    expect(
      container.querySelector('[data-slot="file-tree-root-drop"]'),
    ).toBeNull();
    expect(addButton.closest("[inert]")).toBeNull();

    dispatchDrag("dragstart", source);
    await waitFor(() =>
      expect(
        container.querySelector('[data-slot="file-tree-root-drop"]') !== null,
      ).toBe(true),
    );
    const host = container.querySelector(
      '[data-slot="file-tree-root-drop"]',
    )?.parentElement;
    expect(addButton.closest("[inert]")).not.toBeNull();

    // Tree turns read-only before dragend fires, then becomes editable again.
    rerender(
      <Harness enabled={false} onMove={onMove}>
        <button type="button">{ADD_LABEL}</button>
      </Harness>,
    );
    expect(
      container.querySelector('[data-slot="file-tree-root-drop"]'),
    ).toBeNull();
    expect(addButton.closest("[inert]")).toBeNull();

    rerender(
      <Harness enabled onMove={onMove}>
        <button type="button">{ADD_LABEL}</button>
      </Harness>,
    );
    expect(
      container.querySelector('[data-slot="file-tree-root-drop"]'),
    ).toBeNull();
    expect(addButton.closest("[inert]")).toBeNull();

    // Dropping the same drag after the reset must not move anything.
    if (host) {
      dispatchDrag("dragenter", host);
      dispatchDrag("dragover", host);
      dispatchDrag("drop", host);
    }
    dispatchDrag("dragend", source);
    expect(onMove).not.toHaveBeenCalled();
  });

  test("keeps the row's own height and accepts root drops when the footer has no button", async () => {
    const onMove = mock(() => undefined);
    const { container } = render(
      <Harness className={FILESYSTEM_FOOTER_ROW_HEIGHT_CLASS} onMove={onMove}>
        {null}
      </Harness>,
    );

    const source = screen.getByTestId("nested-row");
    dispatchDrag("dragstart", source);

    await waitFor(() =>
      expect(
        container.querySelector('[data-slot="file-tree-root-drop"]') !== null,
      ).toBe(true),
    );
    const overlay = container.querySelector(
      '[data-slot="file-tree-root-drop"]',
    );
    const host = overlay?.parentElement;
    expect(host?.className).toContain("min-h-7");
    expect(host?.className).toContain("sm:min-h-6");

    if (host) {
      dispatchDrag("dragenter", host);
      dispatchDrag("dragover", host);
      dispatchDrag("drop", host);
    }
    dispatchDrag("dragend", source);

    expect(onMove).toHaveBeenCalledWith(["child-1"], null);
    expect(
      container.querySelector('[data-slot="file-tree-root-drop"]'),
    ).toBeNull();
  });
});
