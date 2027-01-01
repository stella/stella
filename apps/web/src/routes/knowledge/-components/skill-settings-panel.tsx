import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import type { SkillIconName } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
import { Switch } from "@stll/ui/switch";
import { cn } from "@stll/ui/utils";

import { SkillAvailabilitySummary } from "./skill-availability-field";
import { SkillExportMenu } from "./skill-export-menu";
import { SkillIconPicker } from "./skill-icon-picker";
import { SKILL_EDITOR_WIDTH_CLASS } from "./skill-page-shape";
import {
  SKILL_INVOCATION_HELP,
  SkillCommandInput,
  SkillInvocationSelect,
} from "./skill-settings-fields";
import type { SkillInvocation } from "./skill-settings-fields";

type SkillSettingsPanelProps = {
  boundClientId: string | null;
  boundWorkspaceId: string | null;
  canEditContent: boolean;
  canEditIcon: boolean;
  command: string;
  commandError: string | null;
  enabled: boolean;
  icon: SkillIconName;
  invocation: SkillInvocation;
  isCommandReadOnly: boolean;
  /** The field for the skill's name. */
  name: ReactNode;
  /** What its icon is suggested from. */
  skill: {
    description: string;
    name: string;
    publication: "published" | "unpublished";
    draft: unknown;
  };
  onChangeCommand: (value: string) => void;
  onChangeIcon: (next: SkillIconName) => void;
  onChangeInvocation: (next: SkillInvocation) => void;
  onCommitCommand: () => void;
  /** Null for a skill that publishing switches on. */
  onToggleEnabled: (() => void) | null;
  saving: boolean;
  scope: "private" | "team";
  skillId: string;
  sharing?: ReactNode;
  state: SkillState;
};

/** Everything that can be set about a skill, one row for each. */
export const SkillSettingsPanel = ({
  boundClientId,
  boundWorkspaceId,
  canEditContent,
  canEditIcon,
  command,
  commandError,
  enabled,
  icon,
  invocation,
  isCommandReadOnly,
  name,
  onChangeCommand,
  onChangeIcon,
  onChangeInvocation,
  onCommitCommand,
  onToggleEnabled,
  saving,
  scope,
  skill,
  skillId,
  sharing,
  state,
}: SkillSettingsPanelProps) => {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const tSettings = useTranslations("knowledge.agentSkills.settingsPage");
  const switchId = "skill-enabled";
  const ids = settingsRowIds(switchId);
  const pendingShare =
    scope === "private" &&
    skill.draft !== null &&
    skill.publication === "published" &&
    canEditContent;
  const draftReason = t("errors.apiCodes.skillAccessPendingDraft");
  const audience = (() => {
    if (scope === "private") {
      return tSettings("whoPrivate");
    }
    if (boundWorkspaceId !== null) {
      return t("knowledge.agentSkills.overview.audienceMatter");
    }
    return boundClientId === null
      ? null
      : t("knowledge.agentSkills.overview.audienceClient");
  })();
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div
        className={cn(
          "mx-auto flex w-full flex-col gap-8 py-5",
          SKILL_EDITOR_WIDTH_CLASS,
        )}
        data-slot="skill-settings"
      >
        <SettingsSection>
          <SettingsRow control="field" title={t("common.name")}>
            <div className="w-full sm:w-72">{name}</div>
          </SettingsRow>
          <SettingsRow control="value" title={tSettings("icon")}>
            {canEditIcon ? (
              <div className="-me-3">
                <SkillIconPicker
                  icon={icon}
                  onPick={onChangeIcon}
                  skill={skill}
                />
              </div>
            ) : (
              <SkillMark icon={icon} size={32} />
            )}
          </SettingsRow>
          <SettingsRow
            control="field"
            footer={
              commandError !== null && (
                <p className="text-destructive text-xs">{commandError}</p>
              )
            }
            title={
              canEditContent ? (
                <DottedDetail
                  title={tSettings("command")}
                  detail={t("knowledge.skills.commandHelp")}
                >
                  {tSettings("command")}
                </DottedDetail>
              ) : (
                t("knowledge.skills.commandName")
              )
            }
          >
            {canEditContent ? (
              <SkillCommandInput
                invalid={commandError !== null}
                onBlur={onCommitCommand}
                onChange={onChangeCommand}
                readOnly={isCommandReadOnly}
                value={command}
              />
            ) : (
              <bdi>{command}</bdi>
            )}
          </SettingsRow>
          <SettingsRow
            control="field"
            title={
              <DottedDetail
                title={t("common.whenToUse")}
                detail={t(SKILL_INVOCATION_HELP[invocation])}
              >
                {t("common.whenToUse")}
              </DottedDetail>
            }
          >
            {canEditContent ? (
              <SkillInvocationSelect
                disabled={saving}
                onChange={onChangeInvocation}
                value={invocation}
              />
            ) : (
              <span>{tSettings(invocation)}</span>
            )}
          </SettingsRow>
        </SettingsSection>
        <SettingsSection>
          {(audience || skill.publication === "published") && (
            <SettingsRow
              control="value"
              title={tSettings("who")}
              description={pendingShare ? draftReason : undefined}
            >
              {audience && <span className="text-sm">{audience}</span>}
              {skill.publication === "published" &&
                (scope === "team" || canEditContent) &&
                !pendingShare &&
                sharing}
              {pendingShare && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled
                  disabledReason={draftReason}
                >
                  {t("chat.share.action")}
                </Button>
              )}
            </SettingsRow>
          )}
          <SettingsRow
            control="value"
            description={
              canEditContent ? tSkills("availabilityFixedHelp") : undefined
            }
            title={tSkills("availabilityLabel")}
          >
            <SkillAvailabilitySummary
              boundClientId={boundClientId}
              boundWorkspaceId={boundWorkspaceId}
            />
          </SettingsRow>
          <SettingsRow control="value" title={tSettings("downloadBody")}>
            <SkillExportMenu skillId={skillId} state={state} />
          </SettingsRow>
          {onToggleEnabled !== null && (
            <SettingsRow
              id={switchId}
              interaction="label"
              control="value"
              title={tSettings("useInChat")}
            >
              <Switch
                id={ids.control}
                aria-labelledby={ids.label}
                checked={enabled}
                disabled={saving}
                disabledReason={t("common.saving")}
                onCheckedChange={onToggleEnabled}
              />
            </SettingsRow>
          )}
        </SettingsSection>
      </div>
    </ScrollArea>
  );
};
