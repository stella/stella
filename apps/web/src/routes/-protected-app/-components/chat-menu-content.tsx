import { NewChatIcon } from "@stll/ui/icons";
import { MenuItem } from "@stll/ui/menu";

export const ChatMenuPending = ({ label }: { label: string }) => (
  <MenuItem disabled>
    <NewChatIcon />
    {label}
  </MenuItem>
);

// Use the menu's roving focus and leave it open while the item retries.
export const chatMenuFailure = {
  action: (label: string, run: () => void) => (
    <MenuItem closeOnClick={false} onClick={run}>
      {label}
    </MenuItem>
  ),
};
