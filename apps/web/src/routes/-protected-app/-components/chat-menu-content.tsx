import { NewChatIcon } from "@stll/ui/icons";
import { MenuItem } from "@stll/ui/menu";

export const ChatMenuPending = ({ label }: { label: string }) => (
  <MenuItem disabled>
    <NewChatIcon />
    {label}
  </MenuItem>
);
