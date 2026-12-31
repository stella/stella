import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { ArrowUpDownIcon, XIcon } from "@stll/ui/icons";
import { ViewToolbarChipFace } from "@stll/ui/view-toolbar-shell";

/*
 * The faces of the sort chips (./sorts.tsx) a loading view draws before the
 * page mounts: no menu, no Base UI, so a pending view the server paints
 * before the providers mount can draw them.
 */

type SortChipsFaceProps = {
  /** The view's sorts, in order; their names wait on the properties. */
  sorts: readonly { propertyId: string }[];
  /** As in `SortChips`. */
  addSort?: "button" | "elsewhere" | undefined;
};

/**
 * `SortChips` before the properties are read: one chip per sort, with bars
 * where the property's name and the direction go, then "add a sort".
 */
export const SortChipsFace = ({ sorts, addSort }: SortChipsFaceProps) => (
  <>
    {sorts.map((sort) => (
      <ViewToolbarChipFace endIcon={<XIcon />} key={sort.propertyId}>
        <FaceLabelPending className="w-14" />
        <span className="text-muted-foreground font-normal">
          <FaceLabelPending className="w-8" />
        </span>
      </ViewToolbarChipFace>
    ))}
    {addSort !== "elsewhere" && (
      <ButtonFace size="icon-xs" variant="ghost">
        <ArrowUpDownIcon />
      </ButtonFace>
    )}
  </>
);
