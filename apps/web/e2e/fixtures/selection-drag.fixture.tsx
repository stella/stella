import { useState } from "react";
import { createRoot } from "react-dom/client";

import { SelectionToolbar } from "../../src/components/selection-toolbar";
import { selectionToolbarAnchor } from "../../src/components/selection-toolbar.logic";
import type { SelectionToolbarAnchor } from "../../src/components/selection-toolbar.logic";
import { installTextSelectionDragGuard } from "../../src/routes/-text-selection-drag-guard";
import { UNGUARDED_SUFFIX } from "./selection-drag.constants";

const sourceText =
  "A selected passage stays with its words while the reader drags across it. ";

/** Like the chat transcript, the bar opens while the drag is still running
 *  and follows the growing selection, so it can open under the pointer. */
const Fixture = () => {
  const [anchor, setAnchor] = useState<SelectionToolbarAnchor | null>(null);
  return (
    <>
      <div style={{ display: "flex", gap: 24, padding: 24 }}>
        <div
          data-testid="transcript"
          style={{ width: 420, height: 600, overflow: "auto", lineHeight: "24px" }}
          ref={(node) => {
            if (node === null) {
              return undefined;
            }
            const onChange = () => {
              const selection = window.document.getSelection();
              if (
                selection === null ||
                selection.isCollapsed ||
                selection.rangeCount === 0 ||
                !node.contains(selection.anchorNode) ||
                !node.contains(selection.focusNode)
              ) {
                setAnchor(null);
                return;
              }
              setAnchor(
                selectionToolbarAnchor({
                  range: selection.getRangeAt(0),
                  root: node,
                }),
              );
            };
            window.document.addEventListener("selectionchange", onChange);
            return () =>
              window.document.removeEventListener("selectionchange", onChange);
          }}
        >
          {Array.from({ length: 10 }, (_, index) => (
            <p key={index} style={{ margin: "0 0 24px" }}>
              {sourceText.repeat(3)}
            </p>
          ))}
        </div>
        <div data-testid="side" style={{ width: 300, lineHeight: "24px" }}>
          {"Words in another pane that a drag in the transcript never selects. ".repeat(
            8,
          )}
        </div>
      </div>
      {anchor !== null && (
        <SelectionToolbar
          ariaLabel="Selection actions"
          anchorRect={anchor.rect}
          boundaryRect={anchor.bounds}
          doc={window.document}
        >
          <div style={{ pointerEvents: "auto" }}>
            {["Ask", "Quote", "Copy"].map((label) => (
              <button key={label} type="button" style={{ width: 90, height: 32 }}>
                {label}
              </button>
            ))}
          </div>
        </SelectionToolbar>
      )}
    </>
  );
};

if (!window.location.pathname.endsWith(UNGUARDED_SUFFIX)) {
  installTextSelectionDragGuard(window.document);
}
const container = window.document.querySelector("#fixture");
if (container !== null) {
  createRoot(container).render(<Fixture />);
}
