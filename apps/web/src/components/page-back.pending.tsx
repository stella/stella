import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon } from "@stll/ui/icons";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";

export const PageBackIcon = () => (
  <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
);

type PageBackBarFrameProps = {
  arrow: ReactNode;
  /** What stands after the title: a badge, or the page's own button. */
  children?: ReactNode;
  /** One line of text, cut where the bar ends. */
  title: ReactNode;
  /** `label` where the page's own heading follows under the bar. */
  titleRole?: "heading" | "label";
};

/**
 * The row under the top bar: the way back to a record's list, and the page's
 * name. As high as the top bar (`h-12`, its line included) whatever it holds;
 * it takes no class, so no page can size it by padding.
 */
export const PageBackBarFrame = ({
  arrow,
  children,
  title,
  titleRole = "heading",
}: PageBackBarFrameProps) => (
  <div
    className="flex h-12 shrink-0 items-center gap-3 border-b px-4"
    data-slot="page-back-bar"
  >
    {arrow}
    {titleRole === "heading" ? (
      <Heading className="min-w-0" level={1} variant="label">
        {title}
      </Heading>
    ) : (
      <span className="min-w-0 text-sm font-medium">{title}</span>
    )}
    {children}
  </div>
);

/** `PageBackBar` before it is known where it leads: its arrow is inert. */
export const PageBackBarFace = ({
  title,
  ...frame
}: Omit<PageBackBarFrameProps, "arrow">) => (
  <PageBackBarFrame
    {...frame}
    arrow={
      <ButtonFace size="icon" variant="ghost">
        <PageBackIcon />
      </ButtonFace>
    }
    title={<TruncatedTextFace>{title}</TruncatedTextFace>}
  />
);
