// Passive regression fixture for `no-single-item-menu`.

import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

export const _flagged = () => (
  <Menu>
    <MenuTrigger>Actions</MenuTrigger>
    {/* oxlint-disable-next-line no-single-item-menu/no-single-item-menu */}
    <MenuPopup>
      <MenuItem>Remove</MenuItem>
    </MenuPopup>
  </Menu>
);

export const _allowed = () => (
  <Menu>
    <MenuTrigger>Actions</MenuTrigger>
    {/* expect-clean: no-single-item-menu/no-single-item-menu */}
    <MenuPopup>
      <MenuItem>Rename</MenuItem>
      <MenuItem>Remove</MenuItem>
    </MenuPopup>
  </Menu>
);
