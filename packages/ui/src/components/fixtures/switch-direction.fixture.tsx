import { createRoot } from "react-dom/client";

import { DirectionProvider } from "@base-ui/react/direction-provider";
import { panic } from "better-result";

import { ClockIcon } from "../../icons";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubTrigger,
  MenuTrigger,
} from "../menu";
import { Switch } from "../switch";

// Every switch face, on and off, in the page's reading direction
// (`?dir=rtl` for right to left), with the menu open so its switch items
// are drawn.
const DIRECTION =
  new URL(window.location.href).searchParams.get("dir") === "rtl"
    ? "rtl"
    : "ltr";
document.documentElement.dir = DIRECTION;

const SwitchDirectionFixture = () => (
  <DirectionProvider direction={DIRECTION}>
    <main className="flex flex-col items-start gap-4 p-4">
      <Switch aria-label="Switch on" defaultChecked />
      <Switch aria-label="Switch off" />
      <Switch aria-label="Small switch on" defaultChecked size="sm" />
      <Switch aria-label="Small switch off" size="sm" />
      <Menu defaultOpen modal={false}>
        <MenuTrigger>Options</MenuTrigger>
        <MenuPopup className="w-60">
          <MenuCheckboxItem closeOnClick={false} defaultChecked variant="switch">
            Menu switch on
          </MenuCheckboxItem>
          <MenuCheckboxItem closeOnClick={false} variant="switch">
            Menu switch off
          </MenuCheckboxItem>
          <MenuItem>
            <ClockIcon />
            <span data-testid="icon-row-label">Item</span>
          </MenuItem>
          <MenuSub>
            <MenuSubTrigger data-testid="submenu-row">
              <ClockIcon />
              <span data-testid="icon-row-label">Submenu</span>
            </MenuSubTrigger>
          </MenuSub>
          <MenuCheckboxItem closeOnClick={false} variant="switch">
            <ClockIcon />
            <span data-testid="icon-row-label">Switch</span>
          </MenuCheckboxItem>
        </MenuPopup>
      </Menu>
    </main>
  </DirectionProvider>
);

const root = document.querySelector("#root");
if (root === null) {
  panic("Missing switch direction fixture root");
}
createRoot(root).render(<SwitchDirectionFixture />);
