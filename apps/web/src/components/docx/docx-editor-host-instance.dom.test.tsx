import type { ComponentProps } from "react";

import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { useContext } = await import("react");
const browser = await import("./docx-browser-editor");
const { DocxReadingPlaceContext, readDocxPosition } =
  await import("./docx-reading-position");
const { HostedDocxEditor } = await import("./docx-editor-host-instance");
const { useDocxEditorHostStore } = await import("./docx-editor-host-store");
const { DOCX_EDITOR_SLOT } = await import("./docx-editor-host.logic");

afterEach(() => {
  cleanup();
  mock.restore();
  useDocxEditorHostStore.setState(useDocxEditorHostStore.getInitialState());
  document.body.replaceChildren();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const replaceLabel = "Replace editor";

const Reader = ({
  onScrollTopChange,
}: ComponentProps<typeof browser.DocxBrowserEditor>) => {
  const place = useContext(DocxReadingPlaceContext);
  return (
    <div
      data-folio-scroll=""
      style={{ visibility: "visible" }}
      onScroll={(event) => onScrollTopChange?.(event.currentTarget.scrollTop)}
    >
      <button type="button" onClick={() => place?.mounted()}>
        {replaceLabel}
      </button>
    </div>
  );
};

const open = (full: boolean) => {
  spyOn(browser, "DocxBrowserEditor").mockImplementation(Reader);
  const target = document.createElement("div");
  document.body.append(target);
  const { claimSlot, setSlotElement } = useDocxEditorHostStore.getState();
  const hostKey = "host";
  const claim = {
    bindings: { onClose: () => undefined },
    document: {
      workspaceId: "matter",
      entityId: "entity",
      fileFieldId: "field",
      propertyId: "property",
    },
    canUnlock: true,
    isEditing: false,
    scaleOffset: undefined,
    sequence: 1,
  };
  const slot = full ? DOCX_EDITOR_SLOT.main : DOCX_EDITOR_SLOT.inspector;
  claimSlot(
    hostKey,
    full
      ? { ...claim, slot: DOCX_EDITOR_SLOT.main, surface: "fullView" }
      : {
          ...claim,
          slot: DOCX_EDITOR_SLOT.inspector,
          surface: "inspector",
          initialPosition: 40,
          bindings: { ...claim.bindings, onScrollTopChange: () => undefined },
        },
  );
  setSlotElement({ hostKey, slot, element: target });
  const view = render(<HostedDocxEditor hostKey={hostKey} />);
  const replace = view.getByRole("button", { name: replaceLabel });
  const root = replace.closest<HTMLElement>("[data-folio-scroll]");
  if (!root) {
    throw new Error("Missing reader");
  }
  // Folio renders a group of page shells inside its scroll root.
  const pages = document.createElement("div");
  const page = document.createElement("div");
  page.className = "layout-page";
  page.dataset["pageNumber"] = "1";
  pages.append(page);
  root.append(pages);
  Object.defineProperty(root, "clientHeight", { value: 500 });
  root.getBoundingClientRect = () => new DOMRect(0, 0, 400, 500);
  page.getBoundingClientRect = () => new DOMRect(0, -root.scrollTop, 400, 1000);
  root.scrollTop = 370;
  expect(readDocxPosition(target)).toEqual({ page: 0, fraction: 0.37 });
  fireEvent.scroll(root);
  return { root, replace, target, hostKey, slot, setSlotElement };
};

test("full view remembers a scroll before replacing its editor without an inspector listener", () => {
  const { root, replace } = open(true);
  root.scrollTop = 0;
  fireEvent.click(replace);
  expect(root.scrollTop).toBe(370);
});

test("a detached pane keeps the last measured page over the opening position", () => {
  const { root, target, hostKey, slot, setSlotElement } = open(false);
  target.remove();
  root.scrollTop = 0;
  const next = document.createElement("div");
  document.body.append(next);
  act(() => {
    setSlotElement({ hostKey, slot, element: next });
  });
  expect(next.contains(root)).toBe(true);
  expect(root.scrollTop).toBe(370);
});
