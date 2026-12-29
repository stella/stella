// Passive regression fixture for `no-single-item-menu`.

import {
  Menu,
  MenuAnchor,
  MenuItem,
  MenuPopup,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";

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

export const _flaggedSubmenu = () => (
  <Menu>
    <MenuAnchor />
    <MenuPopup>
      <MenuSub>
        <MenuSubTrigger>Move to</MenuSubTrigger>
        {/* oxlint-disable-next-line no-single-item-menu/no-single-item-menu */}
        <MenuSubPopup>
          <MenuItem>Archive</MenuItem>
        </MenuSubPopup>
      </MenuSub>
    </MenuPopup>
  </Menu>
);

export const _allowedContextMenu = () => (
  <Menu>
    <MenuAnchor />
    {/* expect-clean: no-single-item-menu/no-single-item-menu */}
    <MenuPopup>
      <MenuSub>
        <MenuSubTrigger>Move to</MenuSubTrigger>
        <MenuSubPopup>
          <MenuItem>Archive</MenuItem>
          <MenuItem>Drafts</MenuItem>
        </MenuSubPopup>
      </MenuSub>
    </MenuPopup>
  </Menu>
);
