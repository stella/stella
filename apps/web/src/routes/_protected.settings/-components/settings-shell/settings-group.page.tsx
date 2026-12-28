import type { ComponentType, ReactNode } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { LinkRow } from "@stll/ui/rows";
import { RowValueSkeleton } from "@stll/ui/rows-shell";

import { useProviderLabel } from "@/components/use-provider-label";
import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
import type { SharepointAccessView } from "@/features/sharepoint/sharepoint-hooks";
import { orgSsoSettingsOptions } from "@/features/sso/sso-api";
import { orgTwoFactorSettingsOptions } from "@/features/two-factor/two-factor-policy-api";
import { useFormatter } from "@/i18n/formatting-context";
import type { ExceptionFingerprintKey } from "@/lib/analytics/exception-fingerprint";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  documentTypesOptions,
  mcpConnectorsOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  SettingsGroupPageShell,
  settingsGroupRowPending,
} from "@/routes/_protected.settings/-components/settings-shell/settings-group.pending";
import type {
  SettingsDetail,
  SettingsGroupPath,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import { useSettingsNav } from "@/routes/_protected.settings/-components/settings-shell/use-settings-nav";
import { matterNumberPreset } from "@/routes/_protected.settings/organization/-components/organization/matter-number-presets.logic";
import { useOrganizationModelsSource } from "@/routes/_protected.settings/organization/-components/organization/use-organization-models-source";
import { organizationAnonymizationBlacklistOptions } from "@/routes/_protected.settings/organization/-queries/anonymization-blacklist";
import { dictationVocabularyOptions } from "@/routes/_protected.settings/organization/-queries/dictation-vocabulary";

const SHAREPOINT_GROUP = "/settings/organization/matters";

/** A grouped page: a short list of pages, each with what it is set to now. */
const SettingsGroupPage = ({ to }: { to: SettingsGroupPath }) => {
  const t = useTranslations();
  const { groups, phase, sharepointPhase, sharepointView } = useSettingsNav({
    readSharepoint: to === SHAREPOINT_GROUP,
  });
  const open = new Set<string>(
    groups.flatMap(({ entries }) =>
      entries.flatMap(({ pages }) => pages.map((page) => page.to)),
    ),
  );
  return (
    <SettingsGroupPageShell
      row={(page) => {
        if (phase === "reading" || sharepointPhase === "reading") {
          return settingsGroupRowPending(page);
        }
        if (!open.has(page.to)) {
          return null;
        }
        const Value = PAGE_VALUES[page.to];
        return (
          <LinkRow
            key={page.to}
            link={<Link to={page.to} />}
            title={t(page.labelKey)}
            value={<Value sharepoint={sharepointView} />}
          />
        );
      }}
      to={to}
    />
  );
};

export const SecurityGroupPage = () => (
  <SettingsGroupPage to="/settings/organization/security" />
);
export const AIGroupPage = () => (
  <SettingsGroupPage to="/settings/organization/ai" />
);
export const MattersGroupPage = () => (
  <SettingsGroupPage to="/settings/organization/matters" />
);

const ValueNotRead = () => useTranslations()("common.loadFailed");

type ReadValueProps<TData> = {
  view: QueryView<TData, Error>;
  fingerprintKey: ExceptionFingerprintKey;
  children: (items: TData) => ReactNode;
};

/** A value as it was read. A read that failed says so, also when an older
 *  answer is at hand: the row never shows what may no longer be true. */
const ReadValue = <TData,>({
  children,
  fingerprintKey,
  view,
}: ReadValueProps<TData>): ReactNode => {
  useQueryViewError(view, fingerprintKey);
  switch (view.type) {
    case "pending":
      return <RowValueSkeleton />;
    case "error":
      return <ValueNotRead />;
    case "empty":
      return panic("A settings value is read with an answer for nothing set");
    case "items":
      return view.refetchError === undefined ? (
        children(view.items)
      ) : (
        <ValueNotRead />
      );
    default:
      view satisfies never;
      return panic("Unhandled settings value view");
  }
};

// A successful read with nothing set still leaves a link to the setting.
const ANSWERED = { isEmpty: () => false } as const;

const TwoFactorValue = () => {
  const t = useTranslations();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.twoFactor:query"
      view={queryView(useQuery(orgTwoFactorSettingsOptions()), ANSWERED)}
    >
      {({ requirement }) =>
        requirement === "required"
          ? t("settings.menu.requiredForEveryone")
          : t("internalLibrary.optionalPlaceholder")
      }
    </ReadValue>
  );
};

const SsoValue = () => {
  const t = useTranslations();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.sso:query"
      view={queryView(useQuery(orgSsoSettingsOptions()), ANSWERED)}
    >
      {({ providers, requirement }) => {
        if (providers.length === 0) {
          return t("settings.menu.notSetUp");
        }
        return requirement === "required"
          ? t("settings.menu.requiredForEveryone")
          : t("internalLibrary.optionalPlaceholder");
      }}
    </ReadValue>
  );
};

const ActivityLogValue = () => useTranslations()("settings.menu.whoDidWhat");

const ModelsValue = () => {
  const t = useTranslations();
  const format = useFormatter();
  const label = useProviderLabel();
  const source = useOrganizationModelsSource();
  switch (source.type) {
    case "ownKeys":
      return format.list(source.providers.map((provider) => label(provider)));
    case "builtIn":
      return t("catalogue.firstParty");
    case "keyRequired":
      return t("settings.menu.keyMissing");
    case "reading":
      return <RowValueSkeleton />;
    case "unknown":
      return <ValueNotRead />;
    default:
      source satisfies never;
      return panic("Unhandled source of the organization's models");
  }
};

const ToolsValue = () => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.tools:query"
      view={queryView(
        useQuery(mcpConnectorsOptions(activeOrganizationId)),
        ANSWERED,
      )}
    >
      {({ nativeTools }) =>
        t("settings.menu.toolsOn", {
          on: nativeTools.filter(({ enabled }) => enabled).length,
          total: nativeTools.length,
        })
      }
    </ReadValue>
  );
};

const AnonymizationValue = () => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.anonymization:query"
      view={queryView(
        useQuery(
          organizationAnonymizationBlacklistOptions({
            organizationId: activeOrganizationId,
          }),
        ),
        ANSWERED,
      )}
    >
      {({ entries }) =>
        entries.length === 0
          ? null
          : t("settings.menu.terms", { count: entries.length })
      }
    </ReadValue>
  );
};

const DictationValue = () => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.dictation:query"
      view={queryView(
        useInfiniteQuery({
          ...dictationVocabularyOptions(activeOrganizationId, ""),
          select: ({ pages }) => pages.at(0)?.total ?? 0,
        }),
        ANSWERED,
      )}
    >
      {(count) => (count === 0 ? null : t("settings.menu.words", { count }))}
    </ReadValue>
  );
};

const MatterNumberingValue = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.matterNumbering:query"
      view={queryView(
        useQuery(
          organizationSettingsOptions({
            organizationId: activeOrganizationId,
            userId,
          }),
        ),
        ANSWERED,
      )}
    >
      {({ matterNumberPattern }) => {
        const preset = matterNumberPreset(matterNumberPattern);
        return preset === undefined ? (
          <BidiText>{matterNumberPattern}</BidiText>
        ) : (
          t(`organization.matterNumber.presets.${preset.key}`)
        );
      }}
    </ReadValue>
  );
};

const DocumentTypesValue = () => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.documentTypes:query"
      view={queryView(
        useQuery(documentTypesOptions(activeOrganizationId)),
        ANSWERED,
      )}
    >
      {({ items }) => t("settings.menu.types", { count: items.length })}
    </ReadValue>
  );
};

type SettingsValueProps = {
  /** The page's own read, which also decides whether the row is there. */
  sharepoint: SharepointAccessView;
};

const SharepointValue = ({ sharepoint }: SettingsValueProps) => {
  const t = useTranslations();
  return (
    <ReadValue
      fingerprintKey="SettingsGroup.sharepoint:query"
      view={sharepoint}
    >
      {(access) => {
        switch (access.type) {
          case SHAREPOINT_ACCESS.enabled:
            return t("knowledge.mcp.on");
          case SHAREPOINT_ACCESS.disabled:
            return t("knowledge.mcp.off");
          // No row is drawn for it: the settings map closes the page.
          case SHAREPOINT_ACCESS.unavailable:
            return null;
          default:
            access satisfies never;
            return panic("Unhandled SharePoint access");
        }
      }}
    </ReadValue>
  );
};

/** What each page behind a group is set to; a new page needs its value. */
const PAGE_VALUES = {
  "/settings/organization/two-factor": TwoFactorValue,
  "/settings/organization/sso": SsoValue,
  "/settings/organization/audit-logs": ActivityLogValue,
  "/settings/organization/models": ModelsValue,
  "/settings/organization/tools": ToolsValue,
  "/settings/organization/anonymization": AnonymizationValue,
  "/settings/organization/dictation": DictationValue,
  "/settings/organization/matter-numbering": MatterNumberingValue,
  "/settings/organization/document-types": DocumentTypesValue,
  "/settings/organization/sharepoint": SharepointValue,
} as const satisfies Record<
  SettingsDetail["to"],
  ComponentType<SettingsValueProps>
>;
