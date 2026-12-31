import { SearchFieldFace } from "@stll/ui/control-face";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import { PendingText } from "@/components/pending-text";

const ROW_KEYS = ["first", "second", "third", "fourth", "fifth"];

export function NativeToolsSearchFace() {
  return (
    <SearchFieldFace>
      <PendingText barClassName="w-48" id="admin.toolHints.search" />
    </SearchFieldFace>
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
