import { useId, useRef, useState } from "react";

import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { ownEntry } from "@stll/api-contract/own-key";
import type { ToggleableNativeToolBackendSlug } from "@stll/catalogue";
import { compareByLocale } from "@stll/collation";
import { isCountryCode } from "@stll/country-codes";
import { Collapsible, CollapsiblePanel } from "@stll/ui/collapsible";
import { Heading } from "@stll/ui/heading";
import { LockIcon } from "@stll/ui/icons";
import { SearchField } from "@stll/ui/search-field";
import {
  SettingsPanel,
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
} from "@/components/catalogue/native-tool-label";
import type { CollectionSearch } from "@/components/collection-empty";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { countryName } from "@/lib/jurisdictions";
import { mcpConnectorsOptions } from "@/lib/knowledge/queries";
import type { McpConnectorsResponse } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SettingsFoldTrigger } from "@/routes/_protected.settings/-components/settings-fold";

import { NativeToolsRowsPending } from "./native-tools-list.pending";

type NativeTool = McpConnectorsResponse["nativeTools"][number];

// The API omits unconfigured services. A catalogue entry alone never adds
// a control here. Keep the longer catalogue descriptions searchable.
const hints = {
  ares: "admin.toolHints.ares",
  boe: "admin.toolHints.boe",
  brreg: "admin.toolHints.companies",
  "companies-house": "catalogue.toolDescriptions.companiesHouse",
  denue: "catalogue.toolDescriptions.denue",
  edgar: "catalogue.toolDescriptions.edgar",
  eru: "admin.toolHints.eru",
  gcis: "admin.toolHints.gcis",
  infosoud: "admin.toolHints.infosoud",
  krs: "admin.toolHints.krs",
  normattiva: "admin.toolHints.normattiva",
  orsr: "admin.toolHints.orsr",
  prh: "admin.toolHints.prh",
  "recherche-entreprises": "admin.toolHints.companies",
  rpo: "admin.toolHints.rpo",
  vies: "admin.toolHints.vies",
  "web-search": null,
} as const satisfies Record<ToggleableNativeToolBackendSlug, string | null>;

type Row = {
  tool: NativeTool;
  displayName: string;
  description: string | undefined;
};
type Country = { name: string; rows: Row[]; pinned: boolean };

const useToolGroups = (tools: readonly NativeTool[], query: string) => {
  const t = useTranslations();
  const format = useFormatter();
  const compare = compareByLocale(useFormattingLocale());
  // Keep the whole country in place as switches save and the query refreshes.
  const [pinned] = useState(
    () =>
      new Set(
        tools
          .filter((tool) => tool.enabled || tool.isRecommended)
          .map((tool) => tool.recommendedJurisdictions[0]),
      ),
  );
  const countries = new Map<string, Country>();
  const shared: Row[] = [];
  for (const tool of tools) {
    const hint = ownEntry(hints, tool.slug);
    if (hint === undefined) {
      continue;
    }
    const entry = { slug: tool.slug, kind: "native-tool" };
    const labelKey = nativeToolLabelKey(entry);
    const descriptionKey = nativeToolDescriptionKey(entry);
    const displayName = labelKey ? t(labelKey) : tool.displayName;
    const description = hint ? t(hint) : undefined;
    const [code] = tool.recommendedJurisdictions;
    const country =
      code && code !== "EU" && isCountryCode(code)
        ? countryName(code, format.displayName)
        : undefined;
    if (
      !matchesConnectionQuery(query, [
        country,
        code,
        displayName,
        description,
        tool.slug,
        tool.displayName,
        tool.description,
        descriptionKey ? t(descriptionKey) : undefined,
      ])
    ) {
      continue;
    }
    const row = { tool, displayName, description };
    if (!country || !code) {
      shared.push(row);
      continue;
    }
    const group: Country = countries.get(code) ?? {
      name: country,
      rows: [],
      pinned: pinned.has(code),
    };
    group.rows.push(row);
    countries.set(code, group);
  }
  const byName = (a: Row, b: Row) => compare(a.displayName, b.displayName);
  const local: Country[] = [];
  const other: Country[] = [];
  for (const group of [...countries.values()].toSorted((a, b) =>
    compare(a.name, b.name),
  )) {
    group.rows.sort(byName);
    if (group.pinned || query) {
      local.push(group);
    } else {
      other.push(group);
    }
  }
  return { local, shared: shared.toSorted(byName), other };
};

export const NativeToolsList = () => {
  const t = useTranslations();
  const [search, setSearch] = useState("");
  const noticeId = useId();
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);
  const { activeOrganizationId } = useAuthenticatedUser();
  const view = queryView(useQuery(mcpConnectorsOptions(activeOrganizationId)));
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  return (
    <>
      <div className="flex flex-col gap-2">
        <SearchField
          ref={searchFieldRef}
          aria-label={t("common.search")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setSearch}
          placeholder={t("admin.toolHints.search")}
          value={search}
        />
        {!canEdit && (
          <p
            id={noticeId}
            className="text-muted-foreground flex items-center gap-1.5 text-xs"
          >
            <LockIcon aria-hidden="true" className="size-3.5 shrink-0" />
            {t("admin.toolHints.setByOrganization")}
          </p>
        )}
      </div>
      {view.type === "pending" ? (
        <>
          <div className="sr-only">
            <QueryViewFeedback view={view} />
          </div>
          <NativeToolsRowsPending />
        </>
      ) : (
        <QueryViewFeedback view={view} />
      )}
      {view.type === "items" && (
        <NativeToolsRows
          key={activeOrganizationId}
          tools={view.items.nativeTools}
          canEdit={canEdit}
          noticeId={noticeId}
          search={{
            query,
            onClear: () => setSearch(""),
            field: searchFieldRef,
          }}
        />
      )}
    </>
  );
};

const NativeToolsRows = ({
  tools,
  canEdit,
  noticeId,
  search,
}: {
  tools: readonly NativeTool[];
  canEdit: boolean;
  noticeId: string;
  search: CollectionSearch;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const { local, shared, other } = useToolGroups(tools, search.query);
  const count = other.reduce((sum, group) => sum + group.rows.length, 0);
  const row = (item: Row) => (
    <NativeToolRow
      key={item.tool.slug}
      {...item}
      canEdit={canEdit}
      noticeId={noticeId}
    />
  );

  return (
    <>
      {local.map((group) => (
        <SettingsSection key={group.name} title={group.name}>
          {group.rows.map(row)}
        </SettingsSection>
      ))}
      {(shared.length > 0 || count > 0) && (
        <SettingsSection title={t("admin.toolHints.other")}>
          {shared.map(row)}
          {count > 0 && (
            <SettingsPanel inset="flush">
              <Collapsible>
                <SettingsFoldTrigger
                  label={t("admin.toolHints.more", {
                    count: format.number(count),
                  })}
                />
                <CollapsiblePanel hiddenUntilFound>
                  {other.map((group) => (
                    <section key={group.name}>
                      <div className="text-muted-foreground px-4 pt-3">
                        <Heading level={3} variant="note">
                          {group.name}
                        </Heading>
                      </div>
                      <ul>{group.rows.map(row)}</ul>
                    </section>
                  ))}
                </CollapsiblePanel>
              </Collapsible>
            </SettingsPanel>
          )}
        </SettingsSection>
      )}
      {!local.length && !shared.length && !count && (
        <ul>
          <CollectionEmpty
            filters={null}
            layout="list"
            noRecords={t("common.noResults")}
            search={search}
          />
        </ul>
      )}
    </>
  );
};

const NativeToolRow = ({
  tool,
  displayName,
  description,
  canEdit,
  noticeId,
}: Row & { canEdit: boolean; noticeId: string }) => {
  const t = useTranslations();
  const id = `native-tool-${tool.slug}`;
  const ids = settingsRowIds(id);
  const queryClient = useQueryClient();
  // Search moves a country out of the fold. A remounted row must still
  // wait for its earlier write, even if the request has not returned yet.
  const { activeOrganizationId } = useAuthenticatedUser();
  const mutationKey = ["updateNativeTool", activeOrganizationId, tool.slug];
  const pending = useIsMutating({ mutationKey }) > 0;
  const mutation = useMutation({
    mutationKey,
    mutationFn: resourceMutation({
      mutation: "updateNativeTool",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (enabled: boolean) =>
        unwrapApiResponse(
          await api.mcp["native-tools"]({ slug: tool.slug }).patch({ enabled }),
        ),
    }),
    onError: (error) => notifyUserError(error, t("errors.actionFailed")),
  });

  return (
    <SettingsRow
      id={id}
      interaction="label"
      control="end"
      title={displayName}
      description={description}
    >
      <Switch
        id={ids.control}
        aria-labelledby={ids.label}
        aria-describedby={
          [description && ids.description, !canEdit && noticeId]
            .filter(Boolean)
            .join(" ") || undefined
        }
        checked={tool.enabled}
        disabled={!canEdit || pending}
        disabledReason={
          canEdit
            ? t("common.saving")
            : t("settings.organization.desktopAIActions.adminOnly")
        }
        onCheckedChange={(enabled) => {
          if (canEdit && queryClient.isMutating({ mutationKey }) === 0) {
            mutation.mutate(enabled);
          }
        }}
      />
    </SettingsRow>
  );
};
