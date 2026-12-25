import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { SettingsPanel } from "@stll/ui/settings";

import { SettingsFoldLine } from "@/routes/_protected.settings/-components/settings-fold.pending";

type SettingsFoldProps = {
  label: string;
  /** Read with the label while the fold is closed ("Custom"). */
  status?: ReactNode;
  defaultOpen?: boolean | undefined;
  /** `keep` lets find-in-page reach the closed text; `unmount` renders
   *  heavy controls only once the fold is opened. */
  whenClosed?: "keep" | "unmount" | undefined;
  children: ReactNode;
};

/** The last row of a section's surface: what most visits never need. */
export const SettingsFold = ({
  children,
  defaultOpen = false,
  label,
  status,
  whenClosed = "keep",
}: SettingsFoldProps) => {
  // Read once: the reader opens and closes the fold from then on.
  const [initiallyOpen] = useState(defaultOpen);
  return (
    <SettingsPanel inset="flush">
      <Collapsible defaultOpen={initiallyOpen}>
        <CollapsibleTrigger
          render={
            <Button
              className="group/fold block w-full"
              focusRing="inside"
              variant="plain"
            />
          }
        >
          <SettingsFoldLine status={status}>{label}</SettingsFoldLine>
        </CollapsibleTrigger>
        <CollapsiblePanel hiddenUntilFound={whenClosed === "keep"}>
          <div className="px-4 pb-4">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsPanel>
  );
};

type SettingsDetail = {
  text: string;
  /** The row the text explains; none where the section has one subject. */
  title?: string | undefined;
};

/** A section's closed "Details": the full wording behind its short lines. */
export const SettingsDetails = ({
  details,
}: {
  details: readonly SettingsDetail[];
}) => {
  const t = useTranslations("common");
  return (
    <SettingsFold label={t("details")}>
      <div className="flex max-w-prose flex-col gap-3 text-xs">
        {details.map(({ text, title }) => (
          <div className="flex flex-col gap-0.5" key={text}>
            {title !== undefined && (
              <p className="text-foreground font-medium">{title}</p>
            )}
            <p className="text-muted-foreground text-pretty">{text}</p>
          </div>
        ))}
      </div>
    </SettingsFold>
  );
};
