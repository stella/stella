import type { ReactNode } from "react";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

type InspectorTitleProps = {
  /** True when the entity has no name; the placeholder is shown muted. */
  isEmpty: boolean;
  /** Makes the title a button that starts renaming. */
  onEdit?: (() => void) | undefined;
  wrap?: boolean;
  children: ReactNode;
};

/** Large heading at the top of an inspector view: foreground unless empty. */
export const InspectorTitle = ({
  isEmpty,
  onEdit,
  wrap = false,
  children,
}: InspectorTitleProps) => {
  const tone = isEmpty ? "muted" : "default";
  if (onEdit === undefined) {
    return (
      <Heading
        data-slot="inspector-title"
        level={2}
        tone={tone}
        variant="section"
      >
        {children}
      </Heading>
    );
  }
  // The box draws the hover fill and the inset, and the button runs inline
  // inside the heading, so the title keeps one typographic treatment and
  // its colour, and the button's stretched hit area still covers the whole
  // row. Long titles can keep their full text on as many lines as needed.
  return (
    <div className="hover:bg-accent relative -mx-1 rounded-sm px-1 text-start">
      <Heading
        balance={!wrap}
        className={cn(wrap && "wrap-anywhere whitespace-pre-wrap")}
        data-slot="inspector-title"
        level={2}
        tone={tone}
        variant="section"
      >
        <Button
          className={cn(
            "after:absolute after:inset-0",
            wrap ? "block w-full" : "inline",
          )}
          onClick={onEdit}
          variant="plain"
        >
          {wrap ? (
            children
          ) : (
            <TruncatedText className="whitespace-pre">{children}</TruncatedText>
          )}
        </Button>
      </Heading>
    </div>
  );
};
