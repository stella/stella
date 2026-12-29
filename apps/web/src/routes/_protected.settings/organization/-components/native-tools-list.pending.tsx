import { InputFace } from "@stll/ui/control-face";
import { SearchIcon } from "@stll/ui/icons";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import { PendingText } from "@/components/pending-text";

const ROW_KEYS = ["first", "second", "third", "fourth", "fifth"];

export function NativeToolsSearchFace() {
  return (
    <InputFace className="min-h-11 sm:min-h-0" icon={<SearchIcon />}>
      <PendingText barClassName="w-48" id="admin.toolHints.search" />
    </InputFace>
  );
}

export function NativeToolsRowsPending() {
  return (
    <List aria-busy="true">
      {ROW_KEYS.map((key, index) => (
        <ListItemSkeleton index={index} key={key} trailing="text" />
      ))}
    </List>
  );
}
