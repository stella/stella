import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";

import { Button } from "../button";
import { ReorderHandle, ReorderList } from "../reorder-handle";
import { TooltipProvider } from "../tooltip";
import "./reorder-handle.fixture.css";

const ReorderStory = () => {
  const [items, setItems] = useState(["Payment", "Delivery"]);
  const [disabled, setDisabled] = useState(false);
  const [selected, setSelected] = useState("Payment");
  return (
    <TooltipProvider>
      <main className="m-4 max-w-sm">
        <ReorderList
          itemIds={items}
          disabled={disabled}
          disabledReason="Editing is locked"
          moveUpLabel="Move up"
          moveDownLabel="Move down"
          onMove={(from, to) => {
            const next = [...items];
            const [item] = next.splice(from, 1);
            if (item !== undefined) {
              next.splice(to, 0, item);
              setItems(next);
            }
          }}
        >
          <ol>
            {items.map((name, index) => (
              <Row
                key={name}
                name={name}
                index={index}
                selected={selected === name}
                onSelect={() => setSelected(name)}
              />
            ))}
          </ol>
        </ReorderList>
        <Button variant="outline" onClick={() => setDisabled(!disabled)}>
          {disabled ? "Unlock" : "Lock"}
        </Button>
      </main>
    </TooltipProvider>
  );
};

const Row = ({
  name,
  index,
  selected,
  onSelect,
}: {
  name: string;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) => {
  const rowRef = useRef<HTMLLIElement>(null);
  return (
    <li ref={rowRef} className="flex items-center gap-2 py-2">
      <div>
        <ReorderHandle
          itemId={name}
          rowRef={rowRef}
          label={`Move ${name}`}
          positionLabel={`${name} at ${String(index + 1)}`}
        />
      </div>
      <Button variant="ghost" aria-pressed={selected} onClick={onSelect}>
        {name}
      </Button>
    </li>
  );
};

const root = document.querySelector("#root");
if (root) {
  createRoot(root).render(<ReorderStory />);
}
