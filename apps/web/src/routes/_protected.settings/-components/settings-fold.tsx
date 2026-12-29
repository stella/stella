import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { Heading } from "@stll/ui/heading";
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
        <SettingsFoldTrigger label={label} status={status} />
        <CollapsiblePanel hiddenUntilFound={whenClosed === "keep"}>
          <div className="px-4 pb-4">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsPanel>
  );
};

type SettingsDetail = {
  text: string;
  /** What on the page the text explains. */
  title: string;
};

/** A page's closed "Details": the full wording behind its short lines. */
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
            <Heading level={3} variant="note">
              {title}
            </Heading>
            <p className="text-muted-foreground text-pretty">{text}</p>
          </div>
        ))}
      </div>
    </SettingsFold>
  );
};

/** The same disclosure at the end of a surface or on its own. */
export const SettingsFoldTrigger = ({
  children,
  label,
  status,
}: Pick<SettingsFoldProps, "label" | "status"> & { children?: ReactNode }) => (
  <CollapsibleTrigger
    data-settings-label={label}
    render={
      <Button
        className="group/fold block w-full"
        focusRing="inside"
        variant="plain"
      />
    }
  >
    <SettingsFoldLine status={status}>{children ?? label}</SettingsFoldLine>
  </CollapsibleTrigger>
);
