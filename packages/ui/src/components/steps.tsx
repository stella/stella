import type * as React from "react";

import { cn } from "../lib/utils";
import { cva } from "../lib/variants";
import type { VariantProps } from "../lib/variants";

const stepsVariants = cva("list-decimal ps-6 marker:font-medium", {
  variants: {
    variant: {
      default: "space-y-4",
      compact: "space-y-0.5",
    },
  },
  defaultVariants: { variant: "default" },
});

type StepsProps = React.ComponentProps<"ol"> &
  VariantProps<typeof stepsVariants> & {
    markerStyle: NonNullable<React.CSSProperties["listStyleType"]>;
  };

/** A meaningful procedure, timeline, or ranking. The list owns its numbers. */
const Steps = ({
  className,
  variant,
  markerStyle,
  style,
  ...props
}: StepsProps) => (
  <ol
    className={cn(stepsVariants({ variant }), className)}
    data-slot="steps"
    style={{ ...style, listStyleType: markerStyle }}
    {...props}
  />
);

const Step = ({ className, ...props }: React.ComponentProps<"li">) => (
  <li className={cn("ps-2", className)} data-slot="step" {...props} />
);

export { Step, Steps };
