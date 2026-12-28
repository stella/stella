import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";

import { PermissionsSection } from "../mainview/PermissionsSection";
import type { Permission } from "../shared/permissions";
import { allowsPermission } from "../shared/permissions";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import { PermissionsScene } from "./SetupScenes";

type FixViewProps = {
  onDismiss: () => void;
  permissions: readonly Permission[];
};

/** A permission granted before was turned off; only its rows show. */
export const FixView = ({ onDismiss, permissions }: FixViewProps) => {
  const t = useTranslations("onboarding");
  const [allowed, setAllowed] = useState(false);
  return (
    <>
      <PermissionsScene allowed={allowed} />
      <Heading level={1} variant="display">
        {t("fixTitle")}
      </Heading>
      <p className="text-muted-foreground mt-1 max-w-md text-sm leading-relaxed">
        {t("fixBody")}
      </p>
      <ScrollArea axis="vertical" className="mt-5">
        <div className="bg-card overflow-hidden rounded-xl border">
          <PermissionsSection
            onRows={(rows) =>
              setAllowed(allowsPermission(rows, "notifications"))
            }
            only={permissions}
            window={DESKTOP_TELEMETRY_WINDOWS.onboarding}
          />
        </div>
      </ScrollArea>
      <div className="mt-auto flex justify-end gap-2 pt-5">
        <Button onClick={onDismiss} variant="ghost">
          {t("notNow")}
        </Button>
        <Button onClick={onDismiss}>{t("done")}</Button>
      </div>
    </>
  );
};
