import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";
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
  name: string;
  /** What the service does here, in one line. */
  description: PendingTextKey;
  placeholder: PendingTextKey;
};

export const DEEPL_KEY = {
  id: "deepl-key",
  name: "DeepL",
  description: "translate.settings.description",
  placeholder: "translate.settings.apiKeyPlaceholder",
} as const satisfies ServiceKeyCopy;

export const WEB_SEARCH_KEYS = {
  search: {
    id: "web-search-key-search",
    name: "Tavily",
    description: "webSearch.settings.searchDescription",
    placeholder: "organization.aiConfig.apiKeyPlaceholder",
  },
  fetch: {
    id: "web-search-key-fetch",
    name: "Jina",
    description: "webSearch.settings.fetchDescription",
    placeholder: "organization.aiConfig.apiKeyPlaceholder",
  },
} as const satisfies Record<"search" | "fetch", ServiceKeyCopy>;

/** The section in both phases. */
export const OtherServicesFrame = ({
  children,
  details,
}: {
  /** One row per service. */
  children: ReactNode;
  /** The closed details, or their face. */
  details: ReactNode;
}) => (
  <SettingsSectionPending title="settings.organization.aiPage.services">
    {children}
    {details}
  </SettingsSectionPending>
);

/** One service's row in both phases. */
export const ServiceKeyFrame = ({
  children,
  copy,
  footer,
}: {
  copy: ServiceKeyCopy;
  /** The key and its actions, or their face. */
  children?: ReactNode;
  /** A failed read or save of this key. */
  footer?: ReactNode;
}) => (
  <SettingsRow
    description={
      <PendingText barClassName="w-64 max-w-full" id={copy.description} />
    }
    footer={footer}
    id={copy.id}
    title={copy.name}
  >
    {children}
  </SettingsRow>
);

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
  <OtherServicesFrame details={<SettingsFoldPending />}>
    <ServiceKeyPending copy={DEEPL_KEY} />
    <ServiceKeyPending copy={WEB_SEARCH_KEYS.search} />
    <ServiceKeyPending copy={WEB_SEARCH_KEYS.fetch} />
  </OtherServicesFrame>
);
