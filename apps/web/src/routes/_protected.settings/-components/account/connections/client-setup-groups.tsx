import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import {
  MCP_ANONYMIZED_HTTP_PATH,
  MCP_HTTP_PATH,
  MCP_LAW_HTTP_PATH,
} from "@stll/api-contract";
import { STELLA_CLI_INSTALL_COMMAND } from "@stll/api-contract/stella-cli";
import {
  AnonymizationIcon,
  CaseLawIcon,
  CheckIcon,
  DownloadIcon,
  KeyRoundIcon,
  type LucideIcon,
  ServerIcon,
} from "@stll/ui/icons";
import { ItemRow } from "@stll/ui/rows";
import { SettingsRow } from "@stll/ui/settings";

import {
  CopyControl,
  useCopyControl,
  useCopyControlLabel,
} from "@/components/copy-control";
import { detached } from "@/lib/detached";
import {
  GUIDE_ANCHOR,
  GUIDE_URL,
} from "@/routes/_protected.settings/-components/assistant-setup";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

type SetupRow = {
  id: string;
  icon: LucideIcon;
  title: string;
  /** Plain-language note; omitted when the value speaks for itself. */
  note?: string;
  value: string;
};

/** Everything needed to bring your own client: the MCP endpoints and the CLI.
 *  One-time setup, so it sits below the live connections and hides while the
 *  user searches. */
export const ClientSetupGroups = ({
  apiOrigin,
  restricted,
  children,
}: {
  apiOrigin: string;
  restricted: boolean;
  children: ReactNode;
}) => {
  const t = useTranslations();
  if (restricted) {
    return (
      <SettingsFold label={t("settings.connections.developerTitle")}>
        <ul>
          {children}
          <ItemRow title={t("settings.connections.mcpTitle")} />
          <ItemRow title={t("settings.connections.cliTitle")} />
          <ItemRow title={t("settings.connections.restricted")} />
        </ul>
      </SettingsFold>
    );
  }
  const baseUrl = apiOrigin.replace(/\/$/u, "");

  const mcpRows: SetupRow[] = [
    {
      id: "mcp",
      icon: ServerIcon,
      title: t("settings.connections.mcpUrlLabel"),
      note: t("settings.connections.mcpFullNote"),
      value: `${baseUrl}${MCP_HTTP_PATH}`,
    },
    {
      id: "mcp-anonymized",
      icon: AnonymizationIcon,
      title: t("settings.connections.mcpAnonymizedLabel"),
      note: t("settings.connections.mcpAnonymizedShortNote"),
      value: `${baseUrl}${MCP_ANONYMIZED_HTTP_PATH}`,
    },
    {
      id: "mcp-law",
      icon: CaseLawIcon,
      title: t("settings.connections.mcpLawLabel"),
      note: t("settings.connections.mcpLawShortNote"),
      value: `${baseUrl}${MCP_LAW_HTTP_PATH}`,
    },
  ];
  const cliRows: SetupRow[] = [
    {
      id: "cli-install",
      icon: DownloadIcon,
      title: t("settings.connections.cliInstallLabel"),
      value: STELLA_CLI_INSTALL_COMMAND,
    },
    {
      id: "cli-login",
      icon: KeyRoundIcon,
      title: t("settings.connections.cliLoginLabel"),
      value: `stella auth login --server ${baseUrl}`,
    },
  ];

  // Addresses, variants and commands are for developers; everyone else sets
  // up through their assistant above, so this stays folded away.
  return (
    <SettingsFold label={t("settings.connections.developerTitle")}>
      <ul>
        {children}
        <SettingsRow
          title={t("settings.connections.mcpTitle")}
          description={t("settings.connections.mcpSetupHint")}
        >
          <CopyControl
            label={t("agentSetup.copy")}
            text={t("agentSetup.instructions", {
              guideUrl: `${GUIDE_URL}${GUIDE_ANCHOR.agent}`,
              mcpUrl: `${baseUrl}${MCP_HTTP_PATH}`,
            })}
            size="sm"
          />
        </SettingsRow>
        {mcpRows.map((row) => (
          <SetupItem key={row.id} row={row} />
        ))}
        <ItemRow
          title={t("settings.connections.cliTitle")}
          description={t("settings.connections.cliDescription")}
        />
        {cliRows.map((row) => (
          <SetupItem key={row.id} row={row} />
        ))}
      </ul>
    </SettingsFold>
  );
};

const SetupItem = ({ row }: { row: SetupRow }) => {
  const control = useCopyControl({ payload: row.value });
  const label = useCopyControlLabel(control);

  return (
    <ItemRow
      media={{ type: "icon", icon: row.icon }}
      title={row.title}
      description={
        row.note === undefined
          ? row.value
          : `${row.note} \u2066${row.value}\u2069`
      }
      actions={[
        {
          id: "copy",
          kind: "button",
          label,
          icon: control.copied ? CheckIcon : undefined,
          onPress: () => detached(control.copy(row.value), "connections.copy"),
        },
      ]}
    />
  );
};
