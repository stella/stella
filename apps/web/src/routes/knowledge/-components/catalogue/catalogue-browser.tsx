import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import type { EntityAction } from "@stll/ui/entity-actions";
import {
  EllipsisIcon,
  FileDownIcon,
  MessageSquareIcon,
  PlusIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";

import {
  CatalogueRow,
  type CatalogueRowDisplay,
} from "@/components/catalogue/catalogue-row";
import {
  nativeToolLabelKey,
  toolUse,
} from "@/components/catalogue/native-tool-label";
import type { ToolUse } from "@/components/catalogue/native-tool-label";
import { useOpenChatInInspector } from "@/components/chat/use-request-chat-about";
import { CollectionCreateContent } from "@/components/collection-toolbar.pending";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useInspectorView } from "@/components/inspector/use-inspector-view";
import { McpIcon } from "@/components/mcp-icon";
import {
  useMcpConnectionOAuthRefresh,
  useMcpReconnect,
} from "@/components/mcp-reconnect-button";
import {
  memberKnowledgeActions,
  memberKnowledgeSource,
} from "@/features/knowledge/member/member-knowledge";
import {
  type ToolsCatalogueKind,
  ToolsCatalogueView,
} from "@/features/knowledge/views/tools/tools-catalogue-view";
import { usePermissions } from "@/hooks/use-permissions";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import {
  type CatalogueDisplayEntry,
  isEffectivelyInstalled,
} from "@/lib/knowledge/catalogue-types";
import { mcpConnectionsOptions } from "@/lib/knowledge/queries";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";
import { useChatUnavailableSkills } from "@/lib/prompts/use-chat-unavailable-skills";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { ImportSkillDialog } from "@/routes/knowledge/-components/import-skill-dialog";

import { addCustomActions } from "./add-custom-actions.logic";
import { AddMcpServerSheet } from "./add-mcp-server-sheet";
import { addedEntryOffer } from "./added-entry-offer.logic";
import type {
  AddedEntryOffer,
  AddedEntryOfferOptions,
  ConnectedServices,
} from "./added-entry-offer.logic";
import { InstallPackButton } from "./install-pack-button";
import {
  catalogueEntryChatSkill,
  getToolDetailPayload,
  toolDetailTabId,
} from "./tool-detail";
import { useCatalogueRemoval } from "./use-catalogue-removal";
import { useInstallEntry } from "./use-install-entry";
import { useUninstallEntry } from "./use-uninstall-entry";

export type CatalogueBrowserFilterKind = ToolsCatalogueKind;

type CatalogueBrowserProps = {
  organizationId: string;
  /** Initial kind filter (e.g. from `?kind=mcp` on the unified surface). */
  initialKind?: CatalogueBrowserFilterKind | undefined;
  /** Catalogue slug whose detail panel opens on mount (`?slug=krs`), so a link
   *  from elsewhere in the product lands on the entry it names. */
  initialSlug?: string | undefined;
  /**
   * When true, render the "Add custom" dropdown in the toolbar. Disabled
   * for the onboarding flow.
   */
  showAddCustom?: boolean;
  /** Caller-resolved gate for creating and importing private skills. */
  canCreateSkills: boolean;
  /**
   * Caller-resolved permission gate for creating custom team tools. Members
   * can still create and import private skills. The route owns role loading
   * so this browser cannot trigger a cold non-suspense query during mount.
   */
  canManageCustomTools: boolean;
  /**
   * Seeds the jurisdiction filter so a CZ-based user lands on Tools and
   * sees only CZ + EU entries by default. Mirrors the onboarding step.
   * Universal entries (no jurisdictions) always pass.
   */
  practiceJurisdictions?: readonly PracticeJurisdiction[];
};

const toRowDisplay = (entry: CatalogueDisplayEntry): CatalogueRowDisplay => ({
  slug: entry.slug,
  kind: entry.kind,
  displayName: entry.displayName,
  description: entry.description,
  author: entry.author,
  cost: entry.cost,
  setup: entry.setup,
  icon: entry.icon,
  iconUrl: entry.iconUrl,
  jurisdictions: entry.jurisdictions,
  invocation: entry.invocation,
  binding: entry.binding,
  skillIcon: entry.skillIcon,
  // What "Install recommended" adds is marked in the list below it.
  isRecommended:
    entry.isRecommendedForOrg && entry.installState === "available",
});

/**
 * The services the viewer connected, by slug. The organization adds a service
 * once, but each member signs in to it on their own, and a chat reads only the
 * viewer's own connections.
 */
const useConnectedServices = (
  organizationId: string,
  enabled: boolean,
): ConnectedServices => {
  const { id: userId } = useAuthenticatedUser();
  const connectionsQuery = useQuery({
    ...mcpConnectionsOptions(organizationId, userId),
    enabled,
  });
  const connectionsView = queryView(connectionsQuery);
  useQueryViewError(connectionsView, "useConnectedServices:query");
  // Signing in ends in another window; the list follows once it is done.
  useMcpConnectionOAuthRefresh(enabled);
  switch (connectionsView.type) {
    case "items":
      return {
        status: "known",
        slugs: new Set(
          connectionsView.items.connections
            .filter(({ suppliesTools }) => suppliesTools)
            .map(({ connectorSlug }) => connectorSlug),
        ),
      };
    case "error":
      return {
        status: "failed",
        retry: () => {
          detached(
            connectionsView.retry(),
            "catalogue-browser.retry-connections",
          );
        },
      };
    case "empty":
    case "pending":
      return { status: "loading" };
    default:
      connectionsView satisfies never;
      return panic("Unknown view of the viewer's connections");
  }
};

/** The organization's tools: the shared catalogue view with the member's
 *  install state, detail inspector, and custom-tool tools in its slots. */
const CatalogueBrowser = ({
  organizationId,
  initialKind,
  initialSlug,
  showAddCustom = true,
  canCreateSkills,
  canManageCustomTools,
  practiceJurisdictions,
}: CatalogueBrowserProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const { data } = memberKnowledgeSource.useToolsCatalogue(organizationId);
  const toolsActions = memberKnowledgeActions.useToolsActions(organizationId);
  const inspector = useInspectorView();
  const canChat = usePermissions({ chat: ["create"] });
  const canConnect = usePermissions({ integration: ["create"] });
  // Active tool-detail tab in the inspector → focused slug for the
  // row highlight. One source of truth; closing the inspector tab
  // clears the highlight automatically.
  const focusedTabId = useInspectorTabsStore((s) => {
    const active = s.tabs.find((tab) => tab.id === s.activeId);
    if (active?.type !== "view") {
      return null;
    }
    if (active.viewType !== "tool-detail") {
      return null;
    }
    return active.id;
  });
  const [addMcpOpen, setAddMcpOpen] = useState(false);
  const [importSkillOpen, setImportSkillOpen] = useState(false);
  // The added service whose token the viewer is about to enter.
  const [tokenFor, setTokenFor] = useState<{
    displayName: string;
    slug: string;
  } | null>(null);

  const entries = data.entries;
  const connectedServices = useConnectedServices(
    organizationId,
    entries.some(
      (entry) => entry.kind === "mcp" && isEffectivelyInstalled(entry),
    ),
  );

  const isOwnSkill = ({ ownSkill }: CatalogueDisplayEntry) => ownSkill !== null;

  const onRowFocus = (entry: CatalogueDisplayEntry) => {
    const tabId = toolDetailTabId(entry.kind, entry.slug);
    if (focusedTabId === tabId) {
      inspector.close(tabId);
      return;
    }
    const labelKey = nativeToolLabelKey({ slug: entry.slug, kind: entry.kind });
    inspector.open({
      type: "tool-detail",
      id: tabId,
      label: labelKey ? t(labelKey) : entry.displayName,
      payload: getToolDetailPayload(entry, organizationId),
      ownerRouteId: "/knowledge/tools",
    });
  };

  // A deep link naming an entry opens its detail panel once the catalogue is
  // loaded (it already is: `catalogueOptions` is a suspense query). Mount-only,
  // so closing the panel does not fight the link on the next render.
  useMountEffect(() => {
    if (initialSlug === undefined) {
      return;
    }
    const linked = entries.find((entry) => entry.slug === initialSlug);
    if (linked) {
      onRowFocus(linked);
    }
  });

  const onSkillSheetChanged = toolsActions.invalidateSkillsAndCatalogue;

  const openNewSkill = () => {
    detached(
      navigate({ to: "/knowledge/tools/skills/new", search: {} }),
      "catalogue-browser.navigate",
    );
  };

  const openEditInstalledSkill = (entry: CatalogueDisplayEntry) => {
    if (entry.kind !== "skill" || entry.installedSkillId === null) {
      return;
    }
    detached(
      navigate({
        to: "/knowledge/tools/skills/$skillId",
        params: { skillId: entry.installedSkillId },
      }),
      "catalogue-browser.navigate",
    );
  };

  const addActions = addCustomActions({
    canManageCustomTools,
    canCreateSkills,
  });
  const showAddCustomMenu = showAddCustom && addActions.length > 0;

  return (
    <ToolsCatalogueView
      addAction={
        showAddCustomMenu ? (
          <div className="flex items-center gap-1">
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    aria-label={t("catalogue.addCustom")}
                    size="icon-xs"
                    title={t("catalogue.addCustom")}
                    type="button"
                    variant="ghost"
                  />
                }
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end" className="w-56">
                {addActions
                  .filter((action) => action !== "skill-blueprint")
                  .map((action) => {
                    switch (action) {
                      case "mcp":
                        return (
                          <MenuItem
                            key={action}
                            onClick={() => setAddMcpOpen(true)}
                          >
                            <McpIcon className="size-4" />
                            {t("catalogue.addCustomMcp")}
                          </MenuItem>
                        );
                      case "skill-import":
                        return (
                          <MenuItem
                            key={action}
                            onClick={() => setImportSkillOpen(true)}
                          >
                            <FileDownIcon className="size-4" />
                            {t("knowledge.agentSkills.importTitle")}
                          </MenuItem>
                        );
                      default: {
                        action satisfies never;
                        return panic(`Unhandled add action: ${String(action)}`);
                      }
                    }
                  })}
              </MenuPopup>
            </Menu>
            {canCreateSkills && (
              <Button
                aria-label={t("knowledge.agentSkills.newSkill")}
                onClick={openNewSkill}
                size="xs"
                title={t("knowledge.agentSkills.newSkill")}
                type="button"
                // Before the first skill, the page's own button leads.
                variant={entries.some(isOwnSkill) ? "default" : "outline"}
              >
                <CollectionCreateContent
                  label={t("knowledge.agentSkills.newSkill")}
                />
              </Button>
            )}
          </div>
        ) : undefined
      }
      initialKind={initialKind}
      isOwnSkill={isOwnSkill}
      onFirstSkill={canCreateSkills ? openNewSkill : undefined}
      // Members can't create connectors, so the empty-connector call to
      // action is for admins and owners, like the add-custom menu.
      mcpEmptyAction={
        canManageCustomTools ? (
          <Button onClick={() => setAddMcpOpen(true)} type="button">
            <PlusIcon className="size-4" />
            {t("catalogue.addCustomMcp")}
          </Button>
        ) : undefined
      }
      practiceJurisdictions={practiceJurisdictions}
      recommendedAction={(inView) => {
        const installableInView = inView.filter(
          (entry) => entry.installState === "available",
        );
        if (installableInView.length === 0) {
          return null;
        }
        return (
          <InstallPackButton
            entries={installableInView}
            organizationId={organizationId}
          />
        );
      }}
      renderEntry={(entry) => (
        <CatalogueEntryRow
          canChat={canChat}
          canConnect={canConnect}
          connectedServices={connectedServices}
          entry={entry}
          focused={focusedTabId === toolDetailTabId(entry.kind, entry.slug)}
          isUnpublished={entry.ownSkill?.published === false}
          key={`${entry.kind}-${entry.slug}`}
          onEditSkill={() => openEditInstalledSkill(entry)}
          onFocus={() => onRowFocus(entry)}
          onTokenNeeded={() =>
            setTokenFor({
              displayName: entry.displayName,
              slug: entry.installedConnectorSlug ?? entry.slug,
            })
          }
          organizationId={organizationId}
        />
      )}
      source={{ entries }}
    >
      <AddMcpServerSheet
        onOpenChange={setAddMcpOpen}
        open={addMcpOpen}
        organizationId={organizationId}
      />
      {tokenFor !== null && (
        <AddMcpServerSheet
          connector={tokenFor}
          key={tokenFor.slug}
          onOpenChange={(open) => {
            if (!open) {
              setTokenFor(null);
            }
          }}
          open
          organizationId={organizationId}
        />
      )}
      {canCreateSkills && (
        <ImportSkillDialog
          canManageTeam={canManageCustomTools}
          onImported={onSkillSheetChanged}
          onOpenChange={setImportSkillOpen}
          open={importSkillOpen}
        />
      )}
    </ToolsCatalogueView>
  );
};

type CatalogueBrowserWithRouteDataProps = {
  canCreateSkills: boolean;
  canManageCustomTools: boolean;
  organizationId: string;
  initialKind?: CatalogueBrowserFilterKind | undefined;
  initialSlug?: string | undefined;
  practiceJurisdictions: readonly PracticeJurisdiction[];
};

export const CatalogueBrowserWithRouteData = ({
  canCreateSkills,
  canManageCustomTools,
  organizationId,
  initialKind,
  initialSlug,
  practiceJurisdictions,
}: CatalogueBrowserWithRouteDataProps) => (
  <CatalogueBrowser
    canCreateSkills={canCreateSkills}
    canManageCustomTools={canManageCustomTools}
    initialKind={initialKind}
    initialSlug={initialSlug}
    organizationId={organizationId}
    practiceJurisdictions={practiceJurisdictions}
  />
);

/** The words a chat starts with, for the reader to finish; a tool that works
 *  on a document needs none. */
const FIRST_WORDS = {
  lookup: "catalogue.firstWords.lookup",
  connection: "catalogue.firstWords.connection",
  document: null,
} as const satisfies Record<ToolUse, TranslationKey | null>;

/** Connects the viewer to a service the organization added: a sign-in window,
 *  the service's token, or nothing more, as the service asks. */
const ConnectServiceButton = ({
  entry,
  onTokenNeeded,
}: {
  entry: CatalogueDisplayEntry;
  onTokenNeeded: () => void;
}) => {
  const t = useTranslations();
  const connect = useMcpReconnect(entry.installedConnectorSlug ?? entry.slug, {
    onTokenNeeded,
  });
  return (
    <Button
      disabled={connect.isPending}
      disabledReason={t("common.connecting")}
      onClick={() => connect.mutate()}
      size="xs"
      type="button"
      variant="outline"
    >
      {t("common.connect")}
    </Button>
  );
};

const STATE_LABEL_KEYS = {
  notConnected: "common.notConnected",
  off: "knowledge.mcp.off",
  on: "knowledge.mcp.on",
} as const satisfies Record<
  Extract<AddedEntryOffer, { type: "state" }>["state"],
  TranslationKey
>;

type AddedEntryActionProps = Omit<AddedEntryOfferOptions, "entry"> & {
  entry: CatalogueDisplayEntry;
  isUnpublished: boolean;
  onTokenNeeded: () => void;
};

/** What an added entry offers: a chat with it, signing in to it first, or
 *  only whether it is on. */
const AddedEntryAction = ({
  entry,
  isUnpublished,
  onTokenNeeded,
  ...viewer
}: AddedEntryActionProps) => {
  const t = useTranslations();
  const isPhone = useIsMobile();
  const openChat = useOpenChatInInspector();
  const offer = addedEntryOffer({ entry, ...viewer });

  switch (offer.type) {
    case "pending":
      return null;
    case "retry":
      return (
        <Button onClick={offer.retry} size="xs" type="button" variant="outline">
          {t("common.retry")}
        </Button>
      );
    case "connect":
      return (
        <ConnectServiceButton entry={entry} onTokenNeeded={onTokenNeeded} />
      );
    case "state":
      return (
        <span className="text-muted-foreground text-xs">
          {t(
            isUnpublished
              ? "knowledge.agentSkills.publishing.notPublished"
              : STATE_LABEL_KEYS[offer.state],
          )}
        </span>
      );
    case "chat": {
      const labelKey = nativeToolLabelKey(entry);
      const firstWordsKey =
        entry.kind === "skill" ? null : FIRST_WORDS[toolUse(entry)];
      const text =
        firstWordsKey === null
          ? undefined
          : t(firstWordsKey, {
              name: labelKey ? t(labelKey) : entry.displayName,
            });
      return (
        <CapabilityAction action={{ capability: "chat" }} surface="control">
          {(capabilityProps) => (
            <Button
              aria-label={isPhone ? t("catalogue.useInChat") : undefined}
              onClick={() => {
                openChat({
                  contextMatterIds: [],
                  skill: catalogueEntryChatSkill(entry),
                  text,
                });
              }}
              size={isPhone ? "icon-sm" : "xs"}
              title={isPhone ? t("catalogue.useInChat") : undefined}
              type="button"
              variant="outline"
              {...capabilityProps}
            >
              {/* A phone's row has room for the name and a small button. */}
              {isPhone ? <MessageSquareIcon /> : t("catalogue.useInChat")}
            </Button>
          )}
        </CapabilityAction>
      );
    }
    default:
      offer satisfies never;
      return panic("Unknown offer of an added tool");
  }
};

type CatalogueEntryRowProps = Pick<
  AddedEntryActionProps,
  "canChat" | "canConnect" | "connectedServices" | "entry" | "onTokenNeeded"
> & {
  focused: boolean;
  isUnpublished: boolean;
  onEditSkill: () => void;
  onFocus: () => void;
  organizationId: string;
};

const CatalogueEntryRow = ({
  canChat,
  canConnect,
  connectedServices,
  entry,
  focused,
  isUnpublished,
  onEditSkill,
  onFocus,
  onTokenNeeded,
  organizationId,
}: CatalogueEntryRowProps) => {
  const t = useTranslations();
  const install = useInstallEntry(organizationId);
  const { id: userId } = useAuthenticatedUser();
  const chatUnavailableSkills = useChatUnavailableSkills(
    organizationId,
    userId,
  );
  const chatMissingTools =
    entry.kind === "skill" && entry.chatSkillId !== null
      ? chatUnavailableSkills?.get(entry.chatSkillId)
      : undefined;
  const uninstall = useUninstallEntry(entry, organizationId);
  const { removal, requestRemoval, confirmDialog } = useCatalogueRemoval({
    entry,
    onRemove: () => uninstall.mutate(),
  });

  const effectivelyInstalled = isEffectivelyInstalled(entry);
  const installable =
    !effectivelyInstalled && entry.installState !== "unavailable";

  const onInstall = () => {
    install.mutate(entry, {
      onSuccess: () => {
        stellaToast.add({
          title: t("catalogue.installed", { name: entry.displayName }),
          type: "success",
        });
      },
      onError: (error) => {
        notifyUserError(error, t("catalogue.installFailed"));
      },
    });
  };

  const menuActions: EntityAction[] = [];
  if (
    effectivelyInstalled &&
    entry.kind === "skill" &&
    entry.installedSkillId !== null
  ) {
    menuActions.push({
      label: t("knowledge.agentSkills.editSkill"),
      onClick: onEditSkill,
    });
  }
  if (!installable && removal !== "none") {
    menuActions.push({
      label: t("common.remove"),
      onClick: requestRemoval,
      variant: "destructive",
      disabled: uninstall.isPending,
      separatorBefore: menuActions.length > 0,
    });
  }

  let actions: React.ReactNode = null;
  if (installable) {
    actions = (
      <Button
        disabled={install.isPending}
        disabledReason={t("common.installing")}
        onClick={(e) => {
          e.stopPropagation();
          onInstall();
        }}
        size="xs"
        type="button"
        variant="outline"
      >
        {install.isPending && (
          <Loader className="size-3.5" label={t("common.loading")} size="sm" />
        )}
        {t("common.add")}
      </Button>
    );
  } else if (uninstall.isPending) {
    actions = <Loader label={t("common.removing")} size="sm" />;
  } else if (effectivelyInstalled) {
    actions = (
      <AddedEntryAction
        isUnpublished={isUnpublished}
        canChat={canChat}
        canConnect={canConnect}
        chatCanRun={
          chatUnavailableSkills !== undefined && chatMissingTools === undefined
        }
        connectedServices={connectedServices}
        entry={entry}
        onTokenNeeded={onTokenNeeded}
      />
    );
  } else if (entry.installState === "unavailable") {
    actions = (
      <span className="text-muted-foreground text-xs">
        {t("catalogue.unavailable")}
      </span>
    );
  }

  return (
    <>
      <CatalogueRow
        actions={actions}
        menuActions={menuActions}
        display={toRowDisplay(entry)}
        focused={focused}
        notice={
          chatMissingTools === undefined
            ? undefined
            : t("catalogue.skillNeedsUnavailableTools", {
                tools: chatMissingTools.join(", "),
              })
        }
        onFocus={onFocus}
      />
      {confirmDialog}
    </>
  );
};
