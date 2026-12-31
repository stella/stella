import { useState } from "react";
import { createRoot } from "react-dom/client";

import { panic } from "better-result";

import { PlusIcon, SearchIcon } from "../../icons";
import { TOOLBAR_ROW_HEIGHT } from "../../inspector/layout-tokens";
import { cn } from "../../lib/utils";
import { Button } from "../button";
import {
  Combobox,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "../combobox";
import { SearchFieldFace } from "../control-face";
import { Input } from "../input";
import { SearchField } from "../search-field";
import { Textarea } from "../textarea";
import "./phone-fields.fixture.css";

const MATTERS = ["Lease review", "Share purchase"];

/**
 * The fields a phone page stacks: a page's own search field and a picker
 * combobox with a leading glyph (the chat history's filters), and a list
 * toolbar whose search sits among `xs` buttons (the matters list).
 */
const Fixture = () => {
  const [pageQuery, setPageQuery] = useState("");
  const [toolbarQuery, setToolbarQuery] = useState("");
  return (
    <main className="flex flex-col gap-3">
      <section className="flex flex-col gap-2 p-4" data-testid="page-filters">
        <SearchField
          aria-label="Search"
          clearLabel="Clear search"
          data-testid="page-search"
          onValueChange={setPageQuery}
          placeholder="Search…"
          value={pageQuery}
        />
        {/* What stands in the search field's place while the page loads. */}
        <span className="flex" data-testid="page-search-face">
          <SearchFieldFace>Search…</SearchFieldFace>
        </span>
        <Combobox items={MATTERS}>
          <ComboboxInput
            aria-label="Matter"
            data-testid="matter-combobox"
            placeholder="Select a matter"
            startAddon={<SearchIcon />}
            triggerLabel="Show matters"
          />
          <ComboboxPopup>
            <ComboboxList>
              {(item: string) => (
                <ComboboxItem key={item} value={item}>
                  {item}
                </ComboboxItem>
              )}
            </ComboboxList>
          </ComboboxPopup>
        </Combobox>
        {/* A bare field whose caller sizes its wrapper: the text box fills
            the 44px the caller gave it. */}
        <Input
          aria-label="Bare"
          className="h-11 w-48 border"
          data-testid="unstyled-input"
          unstyled
        />
        {/* An empty composer is one line, however long its prompt. */}
        {["Search", "Case number, act number, ECLI or keywords, in one box"].map(
          (prompt, index) => (
            <Textarea
              appearance="composer"
              aria-label={prompt}
              data-testid={index === 0 ? "short-prompt" : "long-prompt"}
              key={prompt}
              placeholder={prompt}
              rows={1}
            />
          ),
        )}
      </section>
      <div
        className={cn(
          "flex items-center gap-1 border-b px-2",
          TOOLBAR_ROW_HEIGHT,
        )}
        data-testid="list-toolbar"
      >
        <SearchField
          aria-label="Filter"
          clearLabel="Clear filter"
          data-testid="toolbar-search"
          groupClassName="min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none"
          onValueChange={setToolbarQuery}
          placeholder="Search…"
          size="sm"
          value={toolbarQuery}
        />
        <Button data-testid="toolbar-button" size="xs" variant="ghost">
          Active
        </Button>
        <div className="ms-auto flex items-center gap-1">
          <Button aria-label="New" data-testid="toolbar-create" size="xs">
            <PlusIcon />
          </Button>
        </div>
      </div>
    </main>
  );
};

const root = document.querySelector("#root") ?? panic("missing #root");
createRoot(root).render(<Fixture />);
