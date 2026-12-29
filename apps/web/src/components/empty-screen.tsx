import type { ComponentProps, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import type { LucideIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import type { GuideAnchorProps } from "@/features/guides/guide-anchor";

type EmptyScreenProps = GuideAnchorProps &
  Pick<EmptyScreenShellProps, "description" | "preview"> & {
    secondaryAction?: ReactNode;
    label: string;
    icon: LucideIcon;
    onClick: NonNullable<ComponentProps<typeof Button>["onClick"]>;
    disabledReason?: string | undefined;
  };

/**
 * A page before its first record: what the page is for, what it looks like in
 * use, and the one action that starts it.
 */
export const EmptyScreen = ({
  secondaryAction,
  label,
  description,
  icon: Icon,
  onClick,
  disabledReason,
  preview,
  "data-guide-anchor": guideAnchorId,
}: EmptyScreenProps) => (
  <EmptyScreenShell description={description} preview={preview}>
    <Button
      data-guide-anchor={guideAnchorId}
      disabled={disabledReason !== undefined}
      disabledReason={disabledReason}
      onClick={onClick}
    >
      <Icon />
      {label}
    </Button>
    {secondaryAction}
  </EmptyScreenShell>
);

type EmptyScreenShellProps = {
  compactExampleLabel?: string;
  /** What starts the page: a button, or a short form that takes a name. */
  children: ReactNode;
  /** One sentence for someone who has never seen the page: what it holds and
   *  what that is worth to them. */
  description: string | null;
  /** The page as it looks in use, from `empty-screen-scenes`. */
  preview: ReactNode;
};

/**
 * The frame of a first-use screen. The scene is marked as an example, since
 * its entries stand where the reader's own records will. It answers a press,
 * and nothing in it is saved or leaves the page.
 */
export const EmptyScreenShell = ({
  children,
  compactExampleLabel,
  description,
  preview,
}: EmptyScreenShellProps) => {
  const t = useTranslations("common.emptyScreen");
  const label = compactExampleLabel ?? t("example");
  return (
    <section
      className={cn(
        compactExampleLabel
          ? "flex w-full min-w-0 flex-col gap-5 pt-4"
          : "mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-6 px-4 py-10",
      )}
      data-slot="empty-screen"
    >
      {description !== null && (
        <Heading
          className={cn(
            compactExampleLabel
              ? "mx-auto max-w-xs text-center"
              : "mx-auto max-w-lg text-center",
          )}
          level={2}
          variant="title"
        >
          {description}
        </Heading>
      )}
      <div
        aria-label={label}
        className={cn(
          compactExampleLabel
            ? "bg-muted relative isolate overflow-hidden rounded-2xl px-3 pt-14 pb-8"
            : "bg-muted relative isolate h-112 overflow-hidden rounded-2xl sm:h-96",
        )}
        role="group"
      >
        {preview}
        <Badge
          aria-hidden="true"
          className="absolute start-3 top-3"
          tone="media"
        >
          {label}
        </Badge>
      </div>
      {children !== null && children !== undefined && children !== false && (
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center justify-center",
            description === null ? "gap-2" : "gap-1",
          )}
        >
          {children}
        </div>
      )}
    </section>
  );
};
