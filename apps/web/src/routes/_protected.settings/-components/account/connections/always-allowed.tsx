import { useState } from "react";

import { useTranslations } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { CappedItems, shownCappedItems } from "@stll/ui/capped-items";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { GlobeIcon, PencilIcon, PlugIcon } from "@stll/ui/icons";
import { ItemRow, RowsPanel, RowsSection } from "@stll/ui/rows";

import { CHAT_LOCAL_HARNESS_NAMES } from "@/components/chat/chat-run-target-menu.logic";
import { getChatToolIcon } from "@/components/chat/chat-ui-tools";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import {
  removeStandingPermission,
  type StandingPermission,
} from "@/features/chat/chat-agent-permissions";
import {
  removeStandingToolGrant,
  type StandingToolGrant,
} from "@/features/chat/chat-tool-grants";
import { useStandingPermissions } from "@/features/chat/standing-permissions";
import {
  failedStandingReads,
  type ProgramPermission,
  type StandingPermissions,
} from "@/features/chat/standing-permissions.logic";
import { captureUnknownPermission } from "@/features/chat/unknown-permission-telemetry";
import { useMessageLocale } from "@/i18n/message-locale";
import type { TranslationKey } from "@/i18n/types";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { STALE_TIME } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { stepPermissionNameKey } from "@/routes/_protected.settings/-components/account/connections/step-permission-names";

const ROWS_SHOWN = 5;

type PermissionItemProps = {
  icon: typeof GlobeIcon;
  title: string;
  /** Which program may do it, or what it covers of a service; stella's own
   *  steps need none. */
  detail: string | undefined;
  /** Names the permission for a screen reader. */
  name: string;
  limited: boolean;
  remove: { isError: boolean; isPending: boolean };
  onRemove: () => void;
};

const PermissionItem = ({
  icon,
  title,
  detail,
  name,
  limited,
  remove,
  onRemove,
}: PermissionItemProps) => {
  const t = useTranslations();
  const direction = getUiLocaleDirection(useMessageLocale());
  return (
    <ItemRow
      media={{ type: "icon", icon }}
      title={title}
      description={
        detail !== undefined && direction === "rtl" ? `\u200F${detail}` : detail
      }
      status={
        limited
          ? {
              tone: "inactive",
              label: t("admin.toolHints.setByOrganization"),
            }
          : undefined
      }
      state={
        remove.isError
          ? {
              type: "error",
              message: t("settings.connections.permissions.removeFailed"),
            }
          : undefined
      }
      actions={[
        {
          kind: "button",
          label: t("common.remove"),
          ariaLabel: t("settings.connections.permissions.remove", { name }),
          onPress: onRemove,
          pending: remove.isPending,
        },
      ]}
    />
  );
};

const actionKey = (permission: StandingPermission) =>
  permission.harness === "codex"
    ? "settings.connections.permissions.open"
    : "settings.connections.permissions.search";

/** What a program on the user's computer may do. */
const ProgramRow = ({ permission, offByOrganization }: ProgramPermission) => {
  const t = useTranslations();
  const remove = useResourceMutation({
    resource: {
      mutation: "removeStandingPermission",
      scope: { type: "organization" },
    },
    mutationFn: removeStandingPermission,
    retry: false,
  });
  const program = CHAT_LOCAL_HARNESS_NAMES[permission.harness];
  return (
    <PermissionItem
      icon={GlobeIcon}
      title={t(actionKey(permission))}
      detail={program}
      name={program}
      limited={offByOrganization}
      remove={remove}
      onRemove={() => remove.mutate(permission.id)}
    />
  );
};

const SERVICE_REACH_KEYS = {
  everything: "settings.connections.permissions.serviceEverything",
  reading: "settings.connections.permissions.serviceReading",
} as const satisfies Record<
  NonNullable<StandingToolGrant["mcpConnectorCovers"]>,
  TranslationKey
>;

/** The step or the connected service a grant covers, and how far. */
const useGrantWords = () => {
  const t = useTranslations();
  return (grant: StandingToolGrant) => {
    if (grant.toolName !== null) {
      return {
        title: t(
          stepPermissionNameKey(grant.toolName) ??
            "settings.connections.permissions.unknown",
        ),
        detail: undefined,
      };
    }
    const covers = grant.mcpConnectorCovers;
    return {
      title: grant.mcpConnectorName,
      detail: covers === null ? undefined : t(SERVICE_REACH_KEYS[covers]),
    };
  };
};

const grantIcon = ({ toolName }: StandingToolGrant) => {
  if (toolName === null) {
    return PlugIcon;
  }
  return getChatToolIcon(toolName) === "web" ? GlobeIcon : PencilIcon;
};

/** What stella's own AI may do: one of its steps, or a connected service. */
const GrantRow = ({ grant }: { grant: StandingToolGrant }) => {
  const { title, detail } = useGrantWords()(grant);
  const unknown =
    grant.toolName !== null && stepPermissionNameKey(grant.toolName) === null;
  useExternalSyncEffect(() => {
    if (unknown) {
      captureUnknownPermission();
    }
  }, [unknown]);
  const remove = useResourceMutation({
    resource: {
      mutation: "removeStandingToolGrant",
      scope: { type: "organization" },
    },
    mutationFn: removeStandingToolGrant,
    retry: false,
  });
  return (
    <PermissionItem
      icon={grantIcon(grant)}
      title={title}
      detail={detail}
      name={title}
      limited={grant.offByOrganization === true}
      remove={remove}
      onRemove={() => remove.mutate(grant.id)}
    />
  );
};

/** The permissions matching the page's search, by what they allow and whom. */
export const useAlwaysAllowed = ({
  query,
  read,
}: {
  query: string;
  read: boolean;
}): StandingPermissions => {
  const t = useTranslations();
  const grantWords = useGrantWords();
  const list = useStandingPermissions({
    read,
    staleTime: STALE_TIME.ONE.MINUTE,
  });
  if (list.type === "unknown") {
    return list;
  }
  const listNames = [
    t("settings.connections.browserSiteAllowed"),
    t("chat.approval.alwaysAllow"),
  ];
  return {
    ...list,
    steps: {
      ...list.steps,
      rows: list.steps.rows.filter((grant) => {
        const { title, detail } = grantWords(grant);
        return matchesConnectionQuery(query, [
          ...listNames,
          title,
          ...(detail === undefined ? [] : [detail]),
        ]);
      }),
    },
    programs: {
      ...list.programs,
      rows: list.programs.rows.filter(({ permission }) =>
        matchesConnectionQuery(query, [
          ...listNames,
          t("catalogue.toolNames.webSearch"),
          CHAT_LOCAL_HARNESS_NAMES[permission.harness],
          t(actionKey(permission)),
        ]),
      ),
    },
  };
};

/**
 * What AI may do without asking, where each permission is taken back. Hidden
 * while nothing is allowed; what could not be read says so under the rows
 * that were.
 */
export const AlwaysAllowedGroup = ({ list }: { list: StandingPermissions }) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  if (list.type === "unknown") {
    return null;
  }
  const failed = failedStandingReads(list);
  const rows = [
    ...list.steps.rows.map((grant) => ({
      id: grant.id,
      off: grant.offByOrganization === true,
      row: <GrantRow key={grant.id} grant={grant} />,
    })),
    ...list.programs.rows.map(({ permission, offByOrganization }) => ({
      id: permission.id,
      off: offByOrganization,
      row: (
        <ProgramRow
          key={permission.id}
          offByOrganization={offByOrganization}
          permission={permission}
        />
      ),
    })),
  ];
  if (rows.length === 0 && failed === undefined) {
    return null;
  }
  // The line explains a mark, so it stands only with a visible one.
  const someOff = shownCappedItems({
    expanded,
    items: rows,
    limit: ROWS_SHOWN,
  }).some(({ off }) => off);
  return (
    <RowsSection
      title={t("settings.connections.browserSiteAllowed")}
      description={
        rows.length > 0
          ? t("settings.connections.permissions.description")
          : undefined
      }
      footnote={
        someOff
          ? t("settings.connections.permissions.limited", {
              label: t("admin.toolHints.setByOrganization"),
            })
          : undefined
      }
    >
      {rows.length > 0 && (
        <CappedItems
          items={rows}
          limit={ROWS_SHOWN}
          placement="list"
          expansion={{ expanded, onExpandedChange: setExpanded }}
          labels={{
            showLess: t("common.showLess"),
            showMore: (count) =>
              t("settings.connections.permissions.more", { count }),
          }}
        >
          {({ row }) => row}
        </CappedItems>
      )}
      {failed !== undefined && (
        <RowsPanel>
          <RecoverableErrorStatus
            className="flex items-center justify-between gap-2 text-sm"
            message={t("settings.connections.permissions.loadFailed")}
            actions={
              <Button
                loading={failed.retrying}
                variant="outline"
                size="sm"
                onClick={() =>
                  detached(failed.retry(), "chat-agent-permissions.retry")
                }
              >
                {t("common.tryAgain")}
              </Button>
            }
          />
        </RowsPanel>
      )}
    </RowsSection>
  );
};
