import { useState } from "react";
import type { ReactNode } from "react";

import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { Button } from "@stll/ui/button";
import { CheckIcon, ClipboardCopyIcon } from "@stll/ui/icons";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { useNativeStatus } from "./AgentSubscriptionsSection";

const LOCAL_MCP_SETTINGS_EVENT = "local-mcp-settings-changed";
const DEVELOPER_ITEM = "developer";

type LocalMcpSettingsSnapshot = {
  signedIn: boolean;
  shareActivity: boolean;
  shareTranscribe: boolean;
  blockedByPolicy: boolean;
  activityBlockedByPolicy: boolean;
  transcribeBlockedByPolicy: boolean;
  executablePath: string;
  configSnippet?: string | null;
};

const isLocalMcpSettingsSnapshot = (
  value: unknown,
): value is LocalMcpSettingsSnapshot =>
  typeof value === "object" &&
  value !== null &&
  "signedIn" in value &&
  typeof value.signedIn === "boolean" &&
  "shareActivity" in value &&
  typeof value.shareActivity === "boolean" &&
  "shareTranscribe" in value &&
  typeof value.shareTranscribe === "boolean" &&
  "blockedByPolicy" in value &&
  typeof value.blockedByPolicy === "boolean" &&
  "activityBlockedByPolicy" in value &&
  typeof value.activityBlockedByPolicy === "boolean" &&
  "transcribeBlockedByPolicy" in value &&
  typeof value.transcribeBlockedByPolicy === "boolean" &&
  "executablePath" in value &&
  typeof value.executablePath === "string";

const readLocalMcpSettings = async (): Promise<unknown> =>
  invoke("local_mcp_get_settings");

/**
 * Opt-in local stdio MCP server settings for exposing on-device Activity
 * timeline and Transcribe history to local AI assistants.
 */
export const LocalMcpSection = () => {
  const [snapshot, refresh] = useNativeStatus({
    read: readLocalMcpSettings,
    event: LOCAL_MCP_SETTINGS_EVENT,
    isStatus: isLocalMcpSettingsSnapshot,
  });

  if (snapshot === null) {
    return null;
  }

  return (
    <DeveloperAccess
      sharing={snapshot.shareActivity || snapshot.shareTranscribe}
    >
      <LocalMcpRows refresh={refresh} snapshot={snapshot} />
    </DeveloperAccess>
  );
};

/** Folded, as on the web, except while data is being shared: what leaves
 *  the app stays in view. */
const DeveloperAccess = ({
  children,
  sharing,
}: {
  children: ReactNode;
  sharing: boolean;
}) => {
  const t = useTranslations("localMcp");
  return (
    <Accordion defaultValue={sharing ? [DEVELOPER_ITEM] : []}>
      <AccordionItem value={DEVELOPER_ITEM}>
        <AccordionTrigger className="min-h-11">
          <span className="flex flex-col items-start gap-0.5 text-start">
            <span className="text-foreground text-sm font-medium">
              {t("developerTitle")}
            </span>
            <span className="text-muted-foreground text-desc font-normal">
              {t("developerDescription")}
            </span>
          </span>
        </AccordionTrigger>
        <AccordionPanel>
          <div className="px-px py-2">{children}</div>
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
};

const LocalMcpRows = ({
  refresh,
  snapshot,
}: {
  refresh: () => void;
  snapshot: LocalMcpSettingsSnapshot;
}) => {
  const t = useTranslations("localMcp");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [copied, setCopied] = useState(false);

  const updateConsent = async (update: {
    shareActivity?: boolean;
    shareTranscribe?: boolean;
  }) => {
    setSaving(true);
    setSaveError(false);
    const result = await Result.tryPromise(async () =>
      invoke("local_mcp_set_settings", { update }),
    );
    setSaving(false);
    if (Result.isError(result)) {
      setSaveError(true);
    }
    refresh();
  };

  const handleRotateToken = async () => {
    setSaving(true);
    setSaveError(false);
    const result = await Result.tryPromise(async () =>
      invoke("local_mcp_rotate_token"),
    );
    setSaving(false);
    if (Result.isError(result)) {
      setSaveError(true);
    }
    refresh();
  };

  const configSnippet = snapshot.configSnippet ?? null;
  const anyEnabled = snapshot.shareActivity || snapshot.shareTranscribe;

  const handleCopy = async () => {
    const result = await Result.tryPromise(async () =>
      invoke("local_mcp_copy_config"),
    );
    if (Result.isOk(result)) {
      setCopied(true);
      window.setTimeout(() => {
        setCopied(false);
      }, 2000);
    }
  };

  const activityDisabled =
    saving || !snapshot.signedIn || snapshot.activityBlockedByPolicy;
  const transcribeDisabled =
    saving || !snapshot.signedIn || snapshot.transcribeBlockedByPolicy;

  const activityIds = settingsRowIds("local-mcp-activity");
  const transcribeIds = settingsRowIds("local-mcp-transcribe");

  const statusNote = (() => {
    if (snapshot.blockedByPolicy) {
      return t("managedOff");
    }
    if (!snapshot.signedIn) {
      return t("signInRequired");
    }
    return null;
  })();

  const activityFooter = (() => {
    if (saveError) {
      return (
        <p className="text-destructive-foreground text-xs" role="alert">
          {t("errorSave")}
        </p>
      );
    }
    if (statusNote !== null) {
      return <p className="text-muted-foreground text-xs">{statusNote}</p>;
    }
    return null;
  })();

  return (
    <SettingsSection description={t("description")} title={t("title")}>
      <SettingsRow
        description={t("activityDescription")}
        disabled={activityDisabled}
        footer={activityFooter}
        id="local-mcp-activity"
        title={t("activityTitle")}
      >
        <Switch
          aria-describedby={activityIds.description}
          aria-labelledby={activityIds.label}
          checked={snapshot.shareActivity}
          disabled={activityDisabled}
          id="local-mcp-activity"
          onCheckedChange={(checked) => {
            void updateConsent({ shareActivity: checked });
          }}
        />
      </SettingsRow>
      <SettingsRow
        description={t("transcribeDescription")}
        disabled={transcribeDisabled}
        id="local-mcp-transcribe"
        title={t("transcribeTitle")}
      >
        <Switch
          aria-describedby={transcribeIds.description}
          aria-labelledby={transcribeIds.label}
          checked={snapshot.shareTranscribe}
          disabled={transcribeDisabled}
          id="local-mcp-transcribe"
          onCheckedChange={(checked) => {
            void updateConsent({ shareTranscribe: checked });
          }}
        />
      </SettingsRow>
      {anyEnabled && configSnippet !== null ? (
        <SettingsRow
          description={t("configDescription")}
          footer={
            <pre className="text-2xs border-border bg-muted-subtle text-foreground mt-2 rounded-md border p-2.5 font-mono leading-relaxed break-all whitespace-pre-wrap select-all">
              {configSnippet}
            </pre>
          }
          id="local-mcp-config"
          title={t("configTitle")}
        >
          <div className="flex items-center gap-2">
            <Button
              aria-busy={saving}
              onClick={() => {
                if (!saving) {
                  void handleRotateToken();
                }
              }}
              variant="ghost"
            >
              {t("rotateToken")}
            </Button>
            <Button
              aria-busy={saving}
              onClick={() => {
                if (!saving) {
                  void handleCopy();
                }
              }}
              variant="outline"
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3.5" />
                  {t("configCopied")}
                </>
              ) : (
                <>
                  <ClipboardCopyIcon className="size-3.5" />
                  {t("copyConfig")}
                </>
              )}
            </Button>
          </div>
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
};
