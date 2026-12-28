import type { ReactNode } from "react";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { TruncatedText } from "@stll/ui/truncated-text";

type InspectorTitleProps = {
  /** True when the entity has no name; the placeholder is shown muted. */
  isEmpty: boolean;
  /** Makes the title a button that starts renaming. */
  onEdit?: (() => void) | undefined;
  children: ReactNode;
};

/** Large heading at the top of an inspector view: foreground unless empty. */
export const InspectorTitle = ({
  isEmpty,
  onEdit,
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
  // row. The text inside the button is cut at the heading's width; spaces are
  // kept as typed (`whitespace-pre`).
  return (
    <div className="hover:bg-accent relative -mx-1 rounded-sm px-1 text-start">
      <Heading
        data-slot="inspector-title"
        level={2}
        tone={tone}
        variant="section"
      >
        <Button
          className="inline after:absolute after:inset-0"
          onClick={onEdit}
          variant="plain"
        >
          <TruncatedText className="whitespace-pre">{children}</TruncatedText>
        </Button>
      </Heading>
    </div>
  );
};
