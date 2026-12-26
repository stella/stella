import { useRef, useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { SearchField } from "@stll/ui/search-field";
import { Switch } from "@stll/ui/switch";

import { CatalogueEntryIcon } from "@/components/catalogue/catalogue-entry-icon";
import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
} from "@/components/catalogue/native-tool-label";
import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { mcpConnectorsOptions } from "@/lib/knowledge/queries";
import type { McpConnectorsResponse } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";

import { NativeToolsRowsPending } from "./native-tools-list.pending";

type NativeTool = McpConnectorsResponse["nativeTools"][number];

/** A tool's name and description in the reader's language. */
const useNativeToolCopy = () => {
  const t = useTranslations();
  return (tool: NativeTool) => {
    const entry = { slug: tool.slug, kind: "native-tool" };
    const labelKey = nativeToolLabelKey(entry);
    const descriptionKey = nativeToolDescriptionKey(entry);
    return {
      displayName: labelKey ? t(labelKey) : tool.displayName,
      description: descriptionKey ? t(descriptionKey) : tool.description,
    };
  };
};

export const NativeToolsList = () => {
  const t = useTranslations();
  const nativeToolCopy = useNativeToolCopy();
  const [search, setSearch] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const query = toSearchQuery(search);
  const { activeOrganizationId } = useAuthenticatedUser();
  const view = queryView(useQuery(mcpConnectorsOptions(activeOrganizationId)));
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const visible =
    view.type === "items"
      ? view.items.nativeTools.filter((tool) => {
          const { description, displayName } = nativeToolCopy(tool);
          return matchesConnectionQuery(query, [
            displayName,
            description,
            tool.description,
            tool.displayName,
            tool.slug,
          ]);
        })
      : [];

  return (
    <>
      <SearchField
        ref={searchFieldRef}
        aria-label={t("common.search")}
        clearLabel={t("common.clearSearch")}
        onValueChange={setSearch}
        placeholder={t("common.search")}
        value={search}
      />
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
        <List>
          {visible.map((tool) => (
            <NativeToolRow key={tool.slug} tool={tool} canEdit={canEdit} />
          ))}
          {visible.length === 0 && (
            <CollectionEmpty
              filters={null}
              layout="list"
              noRecords={t("common.noResults")}
              search={{
                query,
                onClear: () => setSearch(""),
                field: searchFieldRef,
              }}
            />
          )}
        </List>
      )}
    </>
  );
};

const NativeToolRow = ({
  tool,
  canEdit,
}: {
  tool: NativeTool;
  canEdit: boolean;
}) => {
  const t = useTranslations();
  const { description, displayName } = useNativeToolCopy()(tool);
  const queryClient = useQueryClient();
  const mutation = useMutation({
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
    <ListItem>
      <ListItemMedia>
        <CatalogueEntryIcon
          kind="native-tool"
          slug={tool.slug}
          iconUrl={tool.iconUrl}
          size={18}
        />
      </ListItemMedia>
      <ListItemContent>
        <ListItemTitle>
          <BidiText>{displayName}</BidiText>
        </ListItemTitle>
        <ListItemDescription>{description}</ListItemDescription>
      </ListItemContent>
      <ListItemActions>
        <Switch
          aria-label={displayName}
          checked={tool.enabled}
          disabled={!canEdit || mutation.isPending}
          disabledReason={
            canEdit
              ? t("common.saving")
              : t("settings.organization.desktopAIActions.adminOnly")
          }
          onCheckedChange={(enabled) => mutation.mutate(enabled)}
        />
      </ListItemActions>
    </ListItem>
  );
};
