import type { ComponentProps, ReactElement } from "react";

import { Button } from "@stll/ui/button";
import { TruncatedText } from "@stll/ui/truncated-text";

import { PageBackBarFrame, PageBackIcon } from "./page-back.pending";

type PageBackTarget = {
  /** Where the arrow leads. */
  label: string;
  link: ReactElement;
};

type PageBackBarProps = Omit<
  ComponentProps<typeof PageBackBarFrame>,
  "arrow"
> & { back: PageBackTarget };

/** The way from one record back to its list, and the page's name. */
export const PageBackBar = ({ back, title, ...frame }: PageBackBarProps) => (
  <PageBackBarFrame
    {...frame}
    arrow={
      <Button
        aria-label={back.label}
        render={back.link}
        size="icon"
        variant="ghost"
      >
        <PageBackIcon />
      </Button>
    }
    title={<TruncatedText>{title}</TruncatedText>}
  />
);
