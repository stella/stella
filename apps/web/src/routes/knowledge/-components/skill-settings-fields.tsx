import { useTranslations } from "use-intl";

import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@stll/ui/input-group";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

export type SkillInvocation = "auto" | "manual";

type SkillCommandInputProps = {
  invalid?: boolean;
  onBlur?: () => void;
  onChange: (command: string) => void;
  readOnly?: boolean;
  value: string;
};

/** What a person types in chat to run the skill, after its slash. */
export const SkillCommandInput = ({
  invalid = false,
  onBlur,
  onChange,
  readOnly = false,
  value,
}: SkillCommandInputProps) => {
  const t = useTranslations();
  return (
    <InputGroup className="sm:w-72" dir="ltr">
      <InputGroupAddon>/</InputGroupAddon>
      <InputGroupInput
        aria-invalid={invalid || undefined}
        aria-label={t("knowledge.skills.commandLabel")}
        onBlur={onBlur}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={t("knowledge.skills.commandPlaceholder")}
        readOnly={readOnly}
        value={value}
      />
    </InputGroup>
  );
};

type SkillInvocationSelectProps = {
  disabled?: boolean;
  onChange: (next: SkillInvocation) => void;
  value: SkillInvocation;
};

/** Whether stella may use the skill on its own or only when it is picked. */
export const SkillInvocationSelect = ({
  disabled = false,
  onChange,
  value,
}: SkillInvocationSelectProps) => {
  const t = useTranslations();
  const tSettings = useTranslations("knowledge.agentSkills.settingsPage");
  return (
    <Select
      disabled={disabled}
      onValueChange={(next) => {
        if (next === "auto" || next === "manual") {
          onChange(next);
        }
      }}
      value={value}
    >
      <SelectTrigger
        aria-label={t("common.whenToUse")}
        className="w-full sm:w-72"
      >
        <SelectValue>{tSettings(value)}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value="auto">{tSettings("auto")}</SelectItem>
        <SelectItem value="manual">{tSettings("manual")}</SelectItem>
      </SelectPopup>
    </Select>
  );
};

export const SKILL_INVOCATION_HELP = {
  auto: "knowledge.agentSkills.invocationAutoHelp",
  manual: "knowledge.agentSkills.invocationManualHelp",
} as const satisfies Record<SkillInvocation, string>;
