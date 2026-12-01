import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import { WorkspaceViewSwitcher } from "../../../../workspace-ui/src/view-switcher";
import {
  AlignJustifyIcon,
  ArrowUpDownIcon,
  DownloadIcon,
  EyeIcon,
  FilterIcon,
  PlusIcon,
  SearchIcon,
} from "../../icons";
import { TOOLBAR_ROW_HEIGHT } from "../../inspector/layout-tokens";
import { cn } from "../../lib/utils";
import { Button } from "../button";
import { SelectTriggerFace } from "../control-face";
import { MenuItem } from "../menu";
import { OrientationGate } from "../orientation-gate";
import { ScrollArea } from "../scroll-area";
import { ViewChromeBar, ViewToolbarChrome } from "../view-toolbar-shell";

// A matter's table view as a phone draws it: the top bar, the row of view
// tabs and toolbar controls, and the body's scroll area holding the table
// behind the orientation gate. The controls are the toolbar's own sizes and
// variants (the group-by select keeps its phone width), so the row overflows
// the way the real one does.
const OrientationGateFixture = () => {
  const [revealed, setRevealed] = useState(false);
  const [activeViewId, setActiveViewId] = useState("table");
  const pending = new URLSearchParams(window.location.search).has("pending");

  useEffect(() => {
    document.documentElement.dataset["orientationGateReady"] = "true";
    return () => {
      delete document.documentElement.dataset["orientationGateReady"];
    };
  }, []);

  return (
    <div className="flex h-full flex-col">
      <header
        className={cn(
          "flex shrink-0 items-center border-b px-3",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        Lease review
      </header>
      <div className="flex min-h-0 flex-1 flex-col">
        <ViewChromeBar data-testid="view-chrome">
          <div
            className={cn(
              "flex min-w-0 flex-1 items-center",
              TOOLBAR_ROW_HEIGHT,
            )}
          >
            <WorkspaceViewSwitcher
              actionMenu={{
                label: "View actions",
                renderItems: (view) =>
                  view.id === activeViewId ? <MenuItem>Rename</MenuItem> : null,
              }}
              activeViewId={activeViewId}
              addControl={
                <Button aria-label="Add view" size="icon-xs" variant="ghost">
                  <PlusIcon />
                </Button>
              }
              ariaLabel="Saved views"
              direction="ltr"
              onViewChange={setActiveViewId}
              overflowLabel="Show more"
              renderIcon={() => null}
              reorder={null}
              views={VIEWS}
            />
          </div>
          <ViewToolbarChrome data-testid="view-toolbar">
            <span className="flex items-center">
              <Button aria-label="Find in table" size="icon-xs" variant="ghost">
                <SearchIcon className="size-3.5" />
              </Button>
            </span>
            <Button aria-label="Add filter" size="icon-xs" variant="ghost">
              <FilterIcon className="size-3.5" />
            </Button>
            <Button aria-label="Sort" size="icon-xs" variant="ghost">
              <ArrowUpDownIcon className="size-3.5" />
            </Button>
            <Button aria-label="Columns" size="icon-xs" variant="ghost">
              <EyeIcon className="size-3.5" />
            </Button>
            <span aria-hidden="true" className="bg-border mx-1 h-4 w-px" />
            <span
              className="flex shrink-0 items-center gap-1 text-xs whitespace-nowrap"
              data-testid="group-by"
            >
              <SelectTriggerFace
                className="h-7 min-h-0 w-28 sm:h-6 sm:w-auto sm:min-w-24"
                size="sm"
              >
                None
              </SelectTriggerFace>
            </span>
            <Button aria-label="Content" size="icon-xs" variant="ghost">
              <AlignJustifyIcon className="size-3.5" />
            </Button>
            <Button aria-label="Export" size="icon-xs" variant="ghost">
              <DownloadIcon className="size-3.5" />
            </Button>
          </ViewToolbarChrome>
        </ViewChromeBar>
        <div className="flex min-h-0 flex-1 flex-col">
          <ScrollArea
            axis="vertical"
            className="flex-1"
            data-testid="view-scroll"
          >
            <OrientationGate
              contentLabel="Table"
              description="Turn your device sideways for the full table, or show it here anyway."
              fit="container"
              onReveal={
                // `?pending`: a loading view drawn before the app's messages.
                pending
                  ? null
                  : () => {
                      setRevealed(true);
                    }
              }
              revealLabel="Show anyway"
              revealed={revealed}
              title="Rotate to landscape"
            >
              <ScrollArea className="h-auto" data-testid="table-scroll">
                <table className="w-[1200px] text-sm" data-testid="table">
                  <thead>
                    <tr>
                      {COLUMNS.map((column) => (
                        <th
                          className="border-b px-3 py-2 text-start"
                          key={column}
                        >
                          {column}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ROWS.map((row) => (
                      <tr key={row[0]}>
                        {row.map((cell, index) => (
                          <td
                            className="border-b px-3 py-2"
                            key={COLUMNS[index]}
                          >
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollArea>
            </OrientationGate>
          </ScrollArea>
        </div>
      </div>
    </div>
  );
};

const VIEWS = [
  { id: "table", name: "Table", kind: "table" },
  { id: "board", name: "Board", kind: "kanban" },
];

const COLUMNS = ["Document", "Party", "Term", "Renewal", "Governing law"];

const ROWS = [
  [
    "Office lease, Karlín",
    "Vltava Property s.r.o.",
    "5 years",
    "Automatic",
    "Czech",
  ],
  [
    "Warehouse lease, Brno",
    "Moravia Logistics a.s.",
    "3 years",
    "On notice",
    "Czech",
  ],
  [
    "Parking addendum",
    "Vltava Property s.r.o.",
    "1 year",
    "Automatic",
    "Czech",
  ],
];

const root = document.querySelector("#root");

if (root) {
  createRoot(root).render(<OrientationGateFixture />);
}
