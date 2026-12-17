import type { ComponentProps, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CircleHelpIcon } from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";

import type { GuideAnchorProps } from "@/features/guides/guide-anchor";

const SUPPORT_EMAIL = "hello@stll.app";

type EmptyScreenProps = GuideAnchorProps & {
  secondaryAction?: ReactNode;
  label: string;
  description: string;
  icon: LucideIcon;
  onClick: NonNullable<ComponentProps<typeof Button>["onClick"]>;
  disabledReason?: string | undefined;
};

/** The first-use instruction is itself the action. */
export const EmptyScreen = ({
  secondaryAction,
  label,
  description,
  icon: Icon,
  onClick,
  disabledReason,
  "data-guide-anchor": guideAnchorId,
}: EmptyScreenProps) => {
  const t = useTranslations("common.emptyScreen");
  const help = t("needHelp");
  return (
    <section className="flex min-w-0 flex-wrap items-center justify-center gap-1 px-2 py-12">
      <h2 className="min-w-0">
        <Button
          data-guide-anchor={guideAnchorId}
          disabled={disabledReason !== undefined}
          disabledReason={disabledReason}
          onClick={onClick}
          variant="outline"
        >
          <Icon />
          {label}
        </Button>
      </h2>
      {secondaryAction}
      <Popover>
        <PopoverTrigger
          render={
            <Button
              aria-label={help}
              size="icon"
              tooltip={help}
              variant="muted"
            />
          }
        >
          <CircleHelpIcon />
        </PopoverTrigger>
        <PopoverPanel aria-label={help} className="w-72">
          <p>{description}</p>
          <p className="text-muted-foreground">
            {t("letUsKnowAt")}{" "}
            <a
              className="underline underline-offset-2"
              href={`mailto:${SUPPORT_EMAIL}`}
            >
              {SUPPORT_EMAIL}
            </a>
          </p>
        </PopoverPanel>
      </Popover>
    </section>
  );
};
