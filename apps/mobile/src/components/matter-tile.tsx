import { useLocale } from "use-intl";

import { LIST_ITEM_MEDIA_SIZE } from "@stll/ui/list";
import { MatterIcon } from "@stll/ui/matter-icon";

import type { MatterSummary } from "@/state/matters";

/** The tile beside the large line of a screen that opens with a matter. */
export const MATTER_LEAD_TILE_SIZE = 40;

/** A matter's own tile, its letter in its colour, at the size a row holds. */
export const MatterTile = ({
  matter,
  size = LIST_ITEM_MEDIA_SIZE,
}: {
  matter: Pick<MatterSummary, "color" | "id" | "name">;
  size?: number;
}) => (
  <MatterIcon
    locale={useLocale()}
    matter={{ id: matter.id, color: matter.color ?? null, name: matter.name }}
    size={size}
  />
);
