import { useTranslations } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { CappedItems } from "@stll/ui/capped-items";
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
import type { StandingPermissions } from "@/features/chat/standing-permissions.logic";
import { useMessageLocale } from "@/i18n/message-locale";
import type { TranslationKey } from "@/i18n/types";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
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
const ProgramRow = ({
  permission,
  limited,
}: {
  permission: StandingPermission;
  limited: boolean;
}) => {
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
      limited={limited}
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
  return ({
    mcpConnectorCovers: covers,
    mcpConnectorName,
    toolName,
  }: StandingToolGrant) => {
    if (toolName !== null) {
      return { title: t(stepPermissionNameKey(toolName)), detail: undefined };
    }
    return {
      title: mcpConnectorName ?? "",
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
      limited={false}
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
  const list = useStandingPermissions({ read });
  if (list.type !== "known") {
    return list;
  }
  const listNames = [
    t("settings.connections.browserSiteAllowed"),
    t("chat.approval.alwaysAllow"),
  ];
  return {
    ...list,
    grants: list.grants.filter((grant) => {
      const { title, detail } = grantWords(grant);
      return matchesConnectionQuery(query, [
        ...listNames,
        title,
        ...(detail === undefined ? [] : [detail]),
      ]);
    }),
    permissions: list.permissions.filter((permission) =>
      matchesConnectionQuery(query, [
        ...listNames,
        t("catalogue.toolNames.webSearch"),
        CHAT_LOCAL_HARNESS_NAMES[permission.harness],
        t(actionKey(permission)),
      ]),
    ),
  };
};

/**
 * What AI may do without asking, where each permission is taken back. Hidden
 * while nothing is allowed; a list that could not be read says so.
 */
export const AlwaysAllowedGroup = ({ list }: { list: StandingPermissions }) => {
  const t = useTranslations();
  const title = t("settings.connections.browserSiteAllowed");
  if (list.type === "unknown") {
    return null;
  }
  if (list.type === "failed") {
    return (
      <RowsSection title={title}>
        <RowsPanel>
          <RecoverableErrorStatus
            className="flex items-center justify-between gap-2 text-sm"
            message={t("settings.connections.permissions.loadFailed")}
            actions={
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  detached(list.retry(), "chat-agent-permissions.retry")
                }
              >
                {t("common.tryAgain")}
              </Button>
            }
          />
        </RowsPanel>
      </RowsSection>
    );
  }
  const { programsLimited } = list;
  const rows = [
    ...list.grants.map((grant) => ({
      id: grant.id,
      row: <GrantRow key={grant.id} grant={grant} />,
    })),
    ...list.permissions.map((permission) => ({
      id: permission.id,
      row: (
        <ProgramRow
          key={permission.id}
          limited={programsLimited}
          permission={permission}
        />
      ),
    })),
  ];
  if (rows.length === 0) {
    return null;
  }
  return (
    <RowsSection
      title={title}
      description={t("settings.connections.permissions.description")}
      footnote={
        programsLimited && list.permissions.length > 0
          ? `${t("admin.toolHints.setByOrganization")} · ${t("settings.connections.permissions.limited")}`
          : undefined
      }
    >
      <CappedItems
        items={rows}
        limit={ROWS_SHOWN}
        placement="list"
        labels={{
          showLess: t("common.showLess"),
          showMore: (count) =>
            t("settings.connections.permissions.more", { count }),
        }}
      >
        {({ row }) => row}
      </CappedItems>
    </RowsSection>
  );
};
