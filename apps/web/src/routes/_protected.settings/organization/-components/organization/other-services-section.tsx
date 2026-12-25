import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Trash2Icon } from "@stll/ui/icons";
import { settingsRowIds } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SecretInput } from "@/components/secret-input";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { deepLConfigOptions } from "@/lib/deepl/queries";
import { queryView } from "@/lib/query-view.logic";
import { webSearchConfigOptions } from "@/lib/web-search/queries";
import { SettingsDetails } from "@/routes/_protected.settings/-components/settings-fold";

import { AISettingsSectionFeedback } from "./ai-settings-section";
import type { KeySettingsSectionProps } from "./ai-settings-section";
import {
  DEEPL_KEY,
  OtherServicesFrame,
  ServiceKeyFrame,
  ServiceKeyPending,
  WEB_SEARCH_KEYS,
} from "./other-services-section.pending";

type OtherServicesSectionProps = {
  deepl: KeySettingsSectionProps;
  search: KeySettingsSectionProps;
  fetch: KeySettingsSectionProps;
};

/** The organization's own keys for document translation and web search. */
export const OtherServicesSection = ({
  deepl,
  fetch,
  search,
}: OtherServicesSectionProps) => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const webSearch = queryView(
    useQuery(webSearchConfigOptions({ organizationId: activeOrganizationId })),
  );
  const sharesPlatformKey =
    webSearch.type === "items" &&
    [webSearch.items.search, webSearch.items.fetch].some(
      ({ configured, platformFallback }) => !configured && platformFallback,
    );
  return (
    <OtherServicesFrame
      details={
        <SettingsDetails
          details={[
            { text: t("webSearch.settings.description") },
            ...(sharesPlatformKey
              ? [{ text: t("webSearch.settings.platformFallback") }]
              : []),
          ]}
        />
      }
    >
      <DeepLKeyRow controller={deepl} />
      <WebSearchKeyRow controller={search} kind="search" />
      <WebSearchKeyRow controller={fetch} kind="fetch" />
    </OtherServicesFrame>
  );
};

const DeepLKeyRow = ({
  controller,
}: {
  controller: KeySettingsSectionProps;
}) => {
  const t = useTranslations("translate.settings");
  const { activeOrganizationId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(deepLConfigOptions({ organizationId: activeOrganizationId })),
  );
  if (view.type === "pending") {
    return <ServiceKeyPending copy={DEEPL_KEY} />;
  }
  if (view.type !== "items") {
    return (
      <ServiceKeyFrame
        copy={DEEPL_KEY}
        footer={<QueryViewFeedback view={view} />}
      />
    );
  }
  const config = view.items;
  return (
    <ServiceKeyRow
      controller={controller}
      copy={DEEPL_KEY}
      notice={<QueryViewFeedback view={view} />}
      stored={
        config.configured
          ? {
              type: "own",
              masked: config.apiKeyMasked,
              plan: config.tier === "free" ? t("tierFree") : t("tierPro"),
            }
          : { type: "none" }
      }
    />
  );
};

const WebSearchKeyRow = ({
  controller,
  kind,
}: {
  controller: KeySettingsSectionProps;
  kind: keyof typeof WEB_SEARCH_KEYS;
}) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(webSearchConfigOptions({ organizationId: activeOrganizationId })),
  );
  const copy = WEB_SEARCH_KEYS[kind];
  if (view.type === "pending") {
    return <ServiceKeyPending copy={copy} />;
  }
  if (view.type !== "items") {
    return (
      <ServiceKeyFrame copy={copy} footer={<QueryViewFeedback view={view} />} />
    );
  }
  const config = view.items[kind];
  const withoutOwnKey = config.platformFallback ? "shared" : "none";
  return (
    <ServiceKeyRow
      controller={controller}
      copy={copy}
      notice={<QueryViewFeedback view={view} />}
      stored={
        config.configured
          ? { type: "own", masked: config.apiKeyMasked }
          : { type: withoutOwnKey }
      }
    />
  );
};

/** Which key the service runs on: the organization's own, the platform's
 *  shared one, or none. */
type StoredServiceKey =
  | { type: "own"; masked: string; plan?: string }
  | { type: "shared" }
  | { type: "none" };

type ServiceKeyRowProps = {
  controller: KeySettingsSectionProps;
  copy: Parameters<typeof ServiceKeyFrame>[0]["copy"];
  stored: StoredServiceKey;
  /** A failed refetch's line. */
  notice: ReactNode;
};

const ServiceKeyRow = ({
  controller,
  copy,
  notice,
  stored,
}: ServiceKeyRowProps) => (
  <ServiceKeyFrame
    copy={copy}
    footer={
      <>
        {notice}
        <AISettingsSectionFeedback feedback={controller.feedback} />
      </>
    }
  >
    <ServiceKeyControls controller={controller} copy={copy} stored={stored} />
  </ServiceKeyFrame>
);

const ServiceKeyControls = ({
  controller: { disabled, draft, onCancel, onChange, onEdit, onRemove },
  copy,
  stored,
}: Omit<ServiceKeyRowProps, "notice">) => {
  const t = useTranslations();
  const ids = settingsRowIds(copy.id);
  const saving = t("common.saving");
  switch (draft.action) {
    case "editing":
    case "set":
      return (
        <>
          <span className="flex w-72 max-w-full">
            <SecretInput
              aria-describedby={ids.label}
              aria-label={t("organization.aiConfig.apiKey")}
              autoComplete="off"
              // The press that opened the field asked to type in it.
              autoFocus
              disabled={disabled}
              disabledReason={saving}
              id={ids.control}
              onChange={(event) => onChange(event.target.value)}
              placeholder={t(copy.placeholder)}
              value={draft.action === "set" ? draft.apiKey : ""}
            />
          </span>
          <Button
            aria-describedby={ids.label}
            disabled={disabled}
            disabledReason={saving}
            onClick={onCancel}
            size="sm"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
        </>
      );
    case "cleared":
      return (
        <>
          <span className="text-muted-foreground text-xs">
            {t("common.unsavedChanges")}
          </span>
          <Button
            aria-describedby={ids.label}
            disabled={disabled}
            disabledReason={saving}
            onClick={onCancel}
            size="sm"
            variant="ghost"
          >
            {t("common.undo")}
          </Button>
        </>
      );
    case "untouched":
      return (
        <>
          {stored.type === "own" && (
            <>
              <bdi className="text-muted-foreground font-mono text-xs">
                {stored.masked}
              </bdi>
              {stored.plan !== undefined && (
                <span className="text-muted-foreground text-xs">
                  {stored.plan}
                </span>
              )}
            </>
          )}
          {stored.type === "shared" && (
            <span className="text-muted-foreground text-xs">
              {t("settings.organization.aiPage.sharedKey")}
            </span>
          )}
          <Button
            aria-describedby={ids.label}
            disabled={disabled}
            disabledReason={saving}
            onClick={onEdit}
            size="sm"
            variant="ghost"
          >
            {stored.type === "own"
              ? t("organization.aiConfig.replaceKey")
              : t("settings.organization.aiPage.addKey")}
          </Button>
          {stored.type === "own" && (
            <Button
              aria-describedby={ids.label}
              aria-label={t("common.remove")}
              disabled={disabled}
              disabledReason={saving}
              onClick={onRemove}
              size="icon"
              tooltip={t("common.remove")}
              variant="ghost"
            >
              <Trash2Icon />
            </Button>
          )}
        </>
      );
    default:
      draft satisfies never;
      return panic("Unhandled service key draft");
  }
};
