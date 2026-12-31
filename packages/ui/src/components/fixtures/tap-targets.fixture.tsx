import { useState } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import {
  FileTextIcon,
  FilterIcon,
  ListIcon,
  PlusIcon,
  TrashIcon,
} from "../../icons";
import { Button } from "../button";
import { MenuItem, MenuPopup } from "../menu";
import { ScrollArea } from "../scroll-area";
import { SearchField } from "../search-field";
import { SplitButton } from "../split-button";

const params = new URLSearchParams(window.location.search);

/**
 * Rows as dense as a phone toolbar draws them: icon buttons 4px apart, a split
 * button between plain buttons, and a compact search field beside its row's
 * buttons.
 */
const TapTargetsFixture = () => {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  return (
    <main className="flex min-h-dvh flex-col gap-6 p-4">
      <div aria-label="Icon row" className="flex items-center gap-1" role="toolbar">
        <Button aria-label="Filter" size="icon-xs" variant="ghost">
          <FilterIcon />
        </Button>
        <Button aria-label="List" size="icon-xs" variant="ghost">
          <ListIcon />
        </Button>
        <Button aria-label="Add" size="icon-xs" variant="ghost">
          <PlusIcon />
        </Button>
        <Button aria-label="Delete" size="icon-xs" variant="ghost">
          <TrashIcon />
        </Button>
      </div>
      <div aria-label="Mixed row" className="flex items-center gap-1" role="toolbar">
        <Button size="xs" variant="ghost">
          Sort
        </Button>
        <Button aria-label="Table" size="icon-xs" variant="ghost">
          <ListIcon />
        </Button>
        <Button aria-label="New" size="icon-xs" variant="outline">
          <PlusIcon />
        </Button>
      </div>
      <div aria-label="Split row" className="flex items-center gap-1" role="toolbar">
        <Button aria-label="Before" size="icon-xs" variant="ghost">
          <ListIcon />
        </Button>
        <SplitButton
          menu={
            <MenuPopup>
              <MenuItem>Create from template</MenuItem>
            </MenuPopup>
          }
          menuLabel="More document actions"
          onOpenChange={setOpen}
          onPrimaryClick={() => undefined}
          open={open}
          primaryContent="icon"
          primaryLabel="Create document"
          size="sm"
        >
          <FileTextIcon aria-hidden="true" />
        </SplitButton>
        <Button aria-label="After" size="icon-xs" variant="ghost">
          <PlusIcon />
        </Button>
      </div>
      <div aria-label="Field row" className="flex items-center gap-1" role="toolbar">
        <SearchField
          aria-label="Search"
          clearLabel="Clear search"
          onValueChange={setQuery}
          placeholder="Search"
          size="sm"
          value={query}
        />
        <Button aria-label="Filter results" size="icon-xs" variant="ghost">
          <FilterIcon />
        </Button>
        <Button size="xs" variant="outline">
          New
        </Button>
      </div>
      {/* Rows that touch both sides of the list they scroll in. */}
      <ScrollArea aria-label="Rows" className="h-24" role="region">
        <Button className="w-full" variant="plain">
          <span className="block border-b py-3">A row that is a button</span>
        </Button>
        <div className="relative border-b py-3">
          A row under a button
          <Button
            aria-label="Open the row"
            className="absolute inset-0"
            variant="plain"
          />
        </div>
        <div className="relative border-b py-3">
          <Button
            className="static min-w-0 justify-start after:absolute after:inset-0"
            variant="plain"
          >
            A row its title opens
          </Button>
        </div>
      </ScrollArea>
    </main>
  );
};

document.documentElement.dir = params.get("dir") === "rtl" ? "rtl" : "ltr";

const rootElement = document.querySelector("#root");
if (!rootElement) {
  panic("Missing fixture root");
}

createRoot(rootElement).render(<TapTargetsFixture />);
