import type { CSSProperties } from "react";

import { emptyColor } from "@stll/ui/option-color";

/**
 * The resting surface of a coloured column: a light wash of its swatch, weaker
 * than the drag-over tint. A stage drawn as an empty ring keeps the plain
 * surface, as does a column without a colour.
 */
export const kanbanColumnRestingStyle = (
  color: string | undefined,
): CSSProperties | undefined =>
  color === undefined || color === emptyColor.color
    ? undefined
    : {
        backgroundColor: `color-mix(in srgb, ${color} 12%, var(--background))`,
      };
