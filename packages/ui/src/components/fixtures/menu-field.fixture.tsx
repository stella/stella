import { useState } from "react";
import { createRoot } from "react-dom/client";

import { Button } from "../button";
import { Input } from "../input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../menu";
import "./split-button.fixture.css";

/** A menu whose item opens a field that closes again when it is left empty,
 *  as an "Add" menu of a record does. */
const Fixture = () => {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  return (
    <main>
      <Menu>
        <MenuTrigger render={<Button variant="ghost">Add</Button>} />
        <MenuPopup align="end">
          <MenuItem onClick={() => setOpen(true)}>Email</MenuItem>
          <MenuItem onClick={() => setOpen(true)}>Phone</MenuItem>
        </MenuPopup>
      </Menu>
      {open && (
        <Input
          aria-label="Entry"
          autoFocus
          onBlur={() => {
            if (value === "") {
              setOpen(false);
            }
          }}
          onChange={(event) => setValue(event.currentTarget.value)}
          value={value}
        />
      )}
      <Button variant="ghost">Elsewhere</Button>
    </main>
  );
};

const root = document.querySelector("#root");
if (root) {
  createRoot(root).render(<Fixture />);
}
