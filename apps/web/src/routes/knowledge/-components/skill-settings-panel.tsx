import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import type { SkillState } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";
import type { SkillIconName } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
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
  /** The field for the skill's name. */
  name: ReactNode;
  /** What its icon is suggested from. */
  skill: { description: string; name: string };
  onChangeCommand: (value: string) => void;
  onChangeIcon: (next: SkillIconName) => void;
  onChangeInvocation: (next: SkillInvocation) => void;
  onCommitCommand: () => void;
  /** Null for a skill that publishing switches on. */
  onToggleEnabled: (() => void) | null;
  saving: boolean;
  scope: "private" | "team";
  skillId: string;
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
  state,
}: SkillSettingsPanelProps) => {
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const tSettings = useTranslations("knowledge.agentSkills.settingsPage");
  const audience = (() => {
    if (scope === "private") {
      return tSettings("whoPrivate");
    }
    if (boundWorkspaceId !== null) {
      return tSettings("whoMatter");
    }
    return boundClientId === null
      ? tSettings("whoTeam")
      : tSettings("whoClient");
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
          <SettingsRow title={t("common.name")}>
            <div className="w-full sm:w-72">{name}</div>
          </SettingsRow>
          <SettingsRow title={tSettings("icon")}>
            {canEditIcon ? (
              <SkillIconPicker
                icon={icon}
                onPick={onChangeIcon}
                skill={skill}
              />
            ) : (
              <SkillMark icon={icon} size={32} />
            )}
          </SettingsRow>
          <SettingsRow
            description={t("knowledge.skills.commandHelp")}
            footer={
              commandError !== null && (
                <p className="text-destructive text-xs">{commandError}</p>
              )
            }
            title={tSettings("command")}
          >
            <SkillCommandInput
              invalid={commandError !== null}
              onBlur={onCommitCommand}
              onChange={onChangeCommand}
              readOnly={!canEditContent}
              value={command}
            />
          </SettingsRow>
          <SettingsRow
            description={t(SKILL_INVOCATION_HELP[invocation])}
            title={t("common.whenToUse")}
          >
            <SkillInvocationSelect
              disabled={!canEditContent || saving}
              onChange={onChangeInvocation}
              value={invocation}
            />
          </SettingsRow>
        </SettingsSection>
        <SettingsSection>
          <SettingsRow
            description={tSettings("whoFixed")}
            title={tSettings("who")}
          >
            <span className="text-sm">{audience}</span>
          </SettingsRow>
          <SettingsRow
            description={tSkills("availabilityFixedHelp")}
            title={tSkills("availabilityLabel")}
          >
            <SkillAvailabilitySummary
              boundClientId={boundClientId}
              boundWorkspaceId={boundWorkspaceId}
              scope={scope}
            />
          </SettingsRow>
        </SettingsSection>
        <SettingsSection>
          <SettingsRow
            description={tSettings("downloadBody")}
            title={t("common.download")}
          >
            <SkillExportMenu skillId={skillId} state={state} />
          </SettingsRow>
          {onToggleEnabled !== null && (
            <SettingsRow
              description={tSettings(enabled ? "onBody" : "offBody")}
              title={tSettings(enabled ? "on" : "off")}
            >
              <Button
                disabled={saving}
                disabledReason={t("common.saving")}
                onClick={onToggleEnabled}
                size="sm"
                variant="outline"
              >
                {tSettings(enabled ? "switchOff" : "switchOn")}
              </Button>
            </SettingsRow>
          )}
        </SettingsSection>
      </div>
    </ScrollArea>
  );
};
