import { useState } from "react";
import { createRoot } from "react-dom/client";

import { TabsFace } from "../control-face";
import { SearchField } from "../search-field";
import { ToggleGroup, ToggleGroupItem } from "../toggle-group";
import "./split-button.fixture.css";

const FILTERS = ["All templates", "Uncategorized", "Corporate"];

const Fixture = () => {
  const [chosen, setChosen] = useState("All templates");
  return (
    <main className="flex flex-col items-start gap-4 p-4">
      <SearchField
        aria-label="Search"
        clearLabel="Clear"
        onValueChange={() => undefined}
        size="sm"
        value=""
      />
      <ToggleGroup
        appearance="strip"
        aria-label="Category"
        onValueChange={([value]) => {
          if (value !== undefined) {
            setChosen(value);
          }
        }}
        value={[chosen]}
      >
        {FILTERS.map((filter) => (
          <ToggleGroupItem key={filter} value={filter}>
            {filter}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <TabsFace
        size="sm"
        tabs={FILTERS.map((filter) => ({ key: filter, label: filter }))}
      />
    </main>
  );
};

const root = document.querySelector("#root");
if (root) {
  createRoot(root).render(<Fixture />);
}
