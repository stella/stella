import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/document" });

const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { createPortal } = await import("react-dom");
const { DocxEditSurface } = await import("./docx-edit-surface");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const zoom = "Zoom";
const portaled = "Portaled action";
const approval = "Allow once";
const assistant = "Assistant message";
const paragraph = "Document paragraph";

test.each([zoom, portaled, approval, assistant])(
  "%s leaves the document read-only until content is clicked",
  (label) => {
    const handleUnlock = mock(() => {});
    render(
      <div>
        <DocxEditSurface
          canUnlock
          isEditing={false}
          onEditAttempt={handleUnlock}
        >
          <div className="folio-docx-preview">
            <div role="toolbar">
              <button type="button">{zoom}</button>
            </div>
            <p>{paragraph}</p>
            {createPortal(
              <button type="button">{portaled}</button>,
              document.body,
            )}
          </div>
        </DocxEditSurface>
        <div data-slot="docked-chat-thread">
          <div role="dialog" aria-label="Approve edit">
            <button type="button">
              <span>{approval}</span>
            </button>
          </div>
          <p>{assistant}</p>
        </div>
      </div>,
    );

    fireEvent.mouseDown(screen.getByText(label));
    expect(handleUnlock).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByText(paragraph));
    expect(handleUnlock).toHaveBeenCalledTimes(1);
  },
);
