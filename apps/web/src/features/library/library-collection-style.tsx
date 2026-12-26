import type { CSSProperties } from "react";

import type { LibraryCollectionColor } from "@stll/api-contract/library";
import {
  emptyColor,
  type PaletteColor,
  resolveOptionColor,
} from "@stll/ui/option-color";
import { cn } from "@stll/ui/utils";

import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";

// Eight stored names, eight colours of the palette: `emerald` takes the deep
// blue, because the palette has one green-blue and `teal` holds it.
const COLLECTION_OPTION_COLOR = {
  slate: "gray",
  blue: "blue",
  emerald: "indigo",
  amber: "yellow",
  rose: "fuchsia",
  violet: "violet",
  teal: "teal",
  orange: "orange",
} as const satisfies Record<LibraryCollectionColor, PaletteColor>;

export type CollectionColorTokens = {
  swatchStyle: CSSProperties;
  strokeStyle: CSSProperties;
  chipStyle: CSSProperties;
};

export const collectionColorTokens = (
  color: LibraryCollectionColor | null | undefined,
): CollectionColorTokens => {
  if (!color || color === "slate") {
    return {
      swatchStyle: { backgroundColor: resolveOptionColor("gray").color },
      strokeStyle: { color: "var(--muted-foreground)" },
      chipStyle: {
        backgroundColor: emptyColor.background,
        color: emptyColor.foreground,
      },
    };
  }
  const resolved = resolveOptionColor(COLLECTION_OPTION_COLOR[color]);
  return {
    swatchStyle: { backgroundColor: resolved.color },
    strokeStyle: { color: resolved.color },
    chipStyle: {
      backgroundColor: resolved.background,
      color: resolved.foreground,
    },
  };
};

export const LibraryCollectionFolderIcon = ({
  color,
  open = false,
  className,
}: {
  color: LibraryCollectionColor | null | undefined;
  open?: boolean;
  className?: string;
}) => {
  const { strokeStyle } = collectionColorTokens(color);
  return (
    <span className="inline-flex shrink-0 items-center" style={strokeStyle}>
      <EntityKindIcon
        className={cn("size-3.5 shrink-0", className)}
        folderState={open ? "expanded" : "collapsed"}
        kind="folder"
      />
    </span>
  );
};
