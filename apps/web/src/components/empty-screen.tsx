import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CircleHelpIcon } from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";

import type { GuideAnchorProps } from "@/features/guides/guide-anchor";

const SUPPORT_EMAIL = "hello@stll.app";

type EmptyScreenProps = GuideAnchorProps & {
  label: string;
  description: string;
  icon: LucideIcon;
  onClick: NonNullable<ComponentProps<typeof Button>["onClick"]>;
  disabledReason?: string;
};

/** The first-use instruction is itself the action. */
export const EmptyScreen = ({
  label,
  description,
  icon: Icon,
  onClick,
  disabledReason,
  "data-guide-anchor": guideAnchorId,
}: EmptyScreenProps) => {
  const t = useTranslations("common.emptyScreen");
  const help = `${t("needHelp")} ${t("letUsKnowAt")} ${SUPPORT_EMAIL}`;
  return (
    <section className="flex min-w-0 items-center justify-center gap-1 px-2 py-12">
      <Button
        data-guide-anchor={guideAnchorId}
        disabled={disabledReason !== undefined}
        disabledReason={disabledReason}
        onClick={onClick}
        tooltip={description}
        variant="outline"
      >
        <Icon />
        {label}
      </Button>
      <Button
        aria-label={help}
        render={<a href={`mailto:${SUPPORT_EMAIL}`} />}
        size="icon"
        tooltip={help}
        variant="muted"
      >
        <CircleHelpIcon />
      </Button>
    </section>
  );
};
