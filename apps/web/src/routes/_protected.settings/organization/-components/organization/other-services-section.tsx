import { useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  DeepLLogoIcon,
  JinaLogoIcon,
  TavilyLogoIcon,
} from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronDownIcon, ChevronRightIcon, Trash2Icon } from "@stll/ui/icons";
import { settingsRowIds } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { SecretInput } from "@/components/secret-input";
import { StellaMark } from "@/components/stella-mark";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { deepLConfigOptions } from "@/lib/deepl/queries";
import { queryView } from "@/lib/query-view.logic";
import { webSearchConfigOptions } from "@/lib/web-search/queries";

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
}: OtherServicesSectionProps) => (
  <OtherServicesFrame>
    <DeepLKeyRow controller={deepl} />
    <WebSearchKeyRow controller={search} kind="search" />
    <WebSearchKeyRow controller={fetch} kind="fetch" />
  </OtherServicesFrame>
);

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
  if (kind === "fetch" && !config.platformFallback) {
    return (
      <NativeReader
        controller={controller}
        notice={<QueryViewFeedback view={view} />}
        stored={
          config.configured
            ? { type: "own", masked: config.apiKeyMasked }
            : { type: "none" }
        }
      />
    );
  }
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

// A saved external key can still be managed after switching to the built-in
// reader. It is not evidence that the deployment selected that reader.
const NativeReader = ({
  controller,
  notice,
  stored,
}: Omit<ServiceKeyRowProps, "copy">) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const copy = WEB_SEARCH_KEYS.fetch;
  const title = t(copy.job);
  const detail = t("settings.organization.aiPage.nativeReader");
  const manage =
    stored.type === "own" || controller.draft.action !== "untouched";
  return (
    <ServiceKeyFrame
      copy={{ ...copy, name: "stella" }}
      media={<StellaMark className="size-5" />}
      title={
        <DottedDetail title={title} detail={detail}>
          <span className="text-foreground font-medium">{title}</span>
        </DottedDetail>
      }
      footer={
        <>
          {notice}
          {manage && open && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="me-auto text-sm">{copy.name}</span>
              <ServiceKeyControls
                controller={controller}
                copy={copy}
                stored={stored}
              />
            </div>
          )}
          <AISettingsSectionFeedback feedback={controller.feedback} />
        </>
      }
    >
      {manage ? (
        <span className="-me-2">
          <Button
            variant="muted"
            size="sm"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {t("settings.organization.aiPage.keyless")}
            <DisclosureChevron className="size-4" open={open} />
          </Button>
        </span>
      ) : (
        <span className="text-muted-foreground text-sm">
          {t("settings.organization.aiPage.keyless")}
        </span>
      )}
    </ServiceKeyFrame>
  );
};

const marks = {
  stella: StellaMark,
  DeepL: DeepLLogoIcon,
  Tavily: TavilyLogoIcon,
  Jina: JinaLogoIcon,
};

const ServiceKeyRow = ({
  controller,
  copy,
  notice,
  stored,
}: ServiceKeyRowProps) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const Mark = marks[copy.name];
  const job = t(copy.job);
  const detail =
    copy.name === "Tavily" ? (
      <>
        {t(copy.description)} {t("webSearch.settings.description")}
      </>
    ) : (
      t(copy.description)
    );
  const hasDetails =
    stored.type !== "none" && controller.draft.action === "untouched";
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  const savedStatus =
    copy.name === "Tavily" ? t("common.saved") : t("common.connected");
  const sharedStatus =
    copy.id === WEB_SEARCH_KEYS.fetch.id
      ? t("settings.organization.aiPage.keyless")
      : t("settings.organization.aiPage.viaStella");
  const status = stored.type === "own" ? savedStatus : sharedStatus;
  const controls = (
    <ServiceKeyControls controller={controller} copy={copy} stored={stored} />
  );
  return (
    <ServiceKeyFrame
      media={<Mark aria-hidden="true" className="size-5" />}
      title={
        <DottedDetail title={job} detail={detail}>
          <span className="text-foreground font-medium">{job}</span>
        </DottedDetail>
      }
      control={controller.draft.action === "untouched" ? "end" : "fill"}
      copy={copy}
      footer={
        <>
          {hasDetails && open && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {controls}
            </div>
          )}
          {notice}
          <AISettingsSectionFeedback feedback={controller.feedback} />
        </>
      }
    >
      {hasDetails ? (
        <span className="-me-2">
          <Button
            variant="muted"
            size="sm"
            aria-expanded={open}
            aria-describedby={settingsRowIds(copy.id).label}
            onClick={() => setOpen(!open)}
          >
            {status}
            <Chevron aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          </Button>
        </span>
      ) : (
        controls
      )}
    </ServiceKeyFrame>
  );
};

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
          <Button
            aria-describedby={ids.label}
            disabled={disabled}
            disabledReason={saving}
            onClick={onEdit}
            size="sm"
            variant="outline"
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
