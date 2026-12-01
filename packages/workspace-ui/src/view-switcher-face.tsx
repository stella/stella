"use client";

import { BidiText } from "@stll/ui/bidi-text";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { WORKSPACE_VIEW_TAB_NAME_CLASS } from "./view-strip";
import type { WorkspaceViewSwitcherItem } from "./view-strip";

export {
  WorkspaceViewStrip,
  WorkspaceViewSwitcherFace,
  WorkspaceViewTabFace,
} from "./view-strip";
export type {
  WorkspaceViewStripProps,
  WorkspaceViewSwitcherFaceProps,
  WorkspaceViewSwitcherItem,
  WorkspaceViewTabFaceProps,
} from "./view-strip";

/** A view's name on its tab, cut short at a fixed width; a name that is cut
 *  shows whole on hover, focus or tap. */
export const WorkspaceViewTabName = ({
  name,
  namePlaceholder,
  full,
}: Pick<WorkspaceViewSwitcherItem, "name" | "namePlaceholder"> & {
  full?: boolean;
}) => (
  <TruncatedText
    className={cn(
      !full && WORKSPACE_VIEW_TAB_NAME_CLASS,
      namePlaceholder !== undefined && "text-muted-foreground",
    )}
    render={<BidiText as="span" />}
  >
    {namePlaceholder ?? name}
  </TruncatedText>
);
