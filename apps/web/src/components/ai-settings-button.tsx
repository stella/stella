import type { ComponentProps } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { useMayChangeAISettings } from "@/components/require-ai-key";

/**
 * The way to the organization's AI settings beside a failure that is fixed
 * there. Nothing for a member who may not change them: the failure's own text
 * says whom to ask. It opens on a press only, so nobody is taken away from
 * what they were writing.
 */
export const AISettingsButton = ({
  variant,
}: Pick<ComponentProps<typeof Button>, "variant">) => {
  const t = useTranslations();
  return useMayChangeAISettings() ? (
    <Button
      render={<Link to="/settings/organization/ai" />}
      size="sm"
      variant={variant}
    >
      {t("ai.keyRequired.cta")}
    </Button>
  ) : null;
};
