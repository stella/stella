import type { ComponentProps, ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText, useIntlMounted } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * The keys of the services beside the AI providers (`OtherServicesSection`),
 * beside their pending phase: one row per service, its name and what it does
 * at the start, its key at the end.
 */

type ServiceKeyCopy = {
  /** Names the row's title, line and key field (`settingsRowIds`). */
  id: string;
  /** The service's own name, the same in every language. */
  name: "DeepL" | "Tavily" | "Jina" | "stella";
  job: PendingTextKey;
  /** What the service does here, in one line. */
  description: PendingTextKey;
  placeholder: PendingTextKey;
};

export const DEEPL_KEY = {
  id: "deepl-key",
  name: "DeepL",
  job: "settings.organization.aiPage.translateDocuments",
  description: "translate.settings.description",
  placeholder: "translate.settings.apiKeyPlaceholder",
} as const satisfies ServiceKeyCopy;

export const WEB_SEARCH_KEYS = {
  search: {
    id: "web-search-key-search",
    name: "Tavily",
    job: "settings.organization.aiPage.searchWeb",
    description: "webSearch.settings.searchDescription",
    placeholder: "organization.aiConfig.apiKeyPlaceholder",
  },
  fetch: {
    id: "web-search-key-fetch",
    name: "Jina",
    job: "settings.organization.aiPage.readPages",
    description: "webSearch.settings.fetchDescription",
    placeholder: "organization.aiConfig.apiKeyPlaceholder",
  },
} as const satisfies Record<"search" | "fetch", ServiceKeyCopy>;

/** The section in both phases. */
export const OtherServicesFrame = ({
  children,
}: {
  /** One row per service. */
  children: ReactNode;
}) => (
  <SettingsSectionPending title="knowledge.sections.tools.title">
    {children}
  </SettingsSectionPending>
);

/** One service's row in both phases. */
export const ServiceKeyFrame = ({
  children,
  control,
  copy,
  footer,
  media,
  title,
}: {
  media?: ReactNode;
  title?: ReactNode;
  copy: ServiceKeyCopy;
  /** The key and its actions, or their face. */
  children?: ReactNode;
  control?: ComponentProps<typeof SettingsRow>["control"];
  /** A failed read or save of this key. */
  footer?: ReactNode;
}) => {
  // The name comes with the row's other words, not before them.
  const named = useIntlMounted();
  return (
    <SettingsRow
      control={control}
      media={media}
      footer={footer}
      id={copy.id}
      title={
        <span className="flex flex-col items-start gap-0.5">
          {title ?? <PendingText id={copy.job} />}
          <span
            className="text-muted-foreground text-xs font-normal"
            dir="auto"
          >
            {named ? copy.name : <FaceLabelPending className="w-14" />}
          </span>
        </span>
      }
    >
      {children}
    </SettingsRow>
  );
};

/** One service's row while its stored key is read. */
export const ServiceKeyPending = ({ copy }: { copy: ServiceKeyCopy }) => (
  <ServiceKeyFrame copy={copy}>
    <ButtonFace size="sm" variant="ghost">
      <PendingText
        barClassName="w-14"
        id="settings.organization.aiPage.addKey"
      />
    </ButtonFace>
  </ServiceKeyFrame>
);

/** The section while the stored keys are read. */
export const OtherServicesSectionPending = () => (
  <OtherServicesFrame>
    <ServiceKeyPending copy={DEEPL_KEY} />
    <ServiceKeyPending copy={WEB_SEARCH_KEYS.search} />
    <ServiceKeyPending copy={WEB_SEARCH_KEYS.fetch} />
  </OtherServicesFrame>
);
