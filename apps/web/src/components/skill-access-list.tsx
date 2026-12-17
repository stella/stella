import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
} from "@stll/ui/combobox";
import {
  SharedWithOrganizationIcon,
  SkillIcon,
  UsersIcon,
  XIcon,
} from "@stll/ui/icons";
import { List, ListItemMedia } from "@stll/ui/list";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow } from "@stll/ui/settings";
import { TruncatedText } from "@stll/ui/truncated-text";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { UserIdentity, UserIdentityAvatar } from "@/components/user-avatar";
import type { TranslationKey } from "@/i18n/types";
import type {
  GrantCommand,
  GrantTarget,
  ListedGrant,
  SkillGrant,
  SkillReviewPolicy,
  SkillReviewSuggestion,
} from "@/lib/knowledge/skill-access";

type Tier = SkillGrant["tier"];
const TIER_LABELS = {
  admin: "knowledge.agentSkills.accessAdmin",
  edit: "knowledge.agentSkills.accessEdit",
  view: "knowledge.agentSkills.accessView",
} as const satisfies Record<Tier, TranslationKey>;

type AccessOption = {
  target: GrantTarget;
  name: string;
  description?: string | undefined;
  image?: string | null | undefined;
};
type Management = {
  pending: boolean;
  write: (command: GrantCommand, onSuccess?: () => void) => void;
};
type Mode = "skill" | "group";

const optionKey = (target: GrantTarget, mode: Mode) =>
  mode === "group"
    ? (target.skillId ?? "all")
    : JSON.stringify([
        target.granteeType,
        target.granteeGroupId,
        target.granteeUserId,
      ]);

const TierSelect = ({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: Tier;
  disabled: boolean;
  onChange: (tier: Tier) => void;
}) => {
  const t = useTranslations();
  return (
    <Select
      disabled={disabled}
      value={value}
      onValueChange={(next) => {
        if (next !== null && next !== value) {
          onChange(next);
        }
      }}
    >
      <SelectTrigger aria-label={label} className="w-36">
        <SelectValue>{t(TIER_LABELS[value])}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {Object.entries(TIER_LABELS).map(([tier, key]) => (
          <SelectItem key={tier} value={tier}>
            {t(key)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

const POLICY_LABELS = {
  direct: "knowledge.agentSkills.reviewDirect",
  second_admin: "knowledge.agentSkills.reviewSecondAdmin",
} as const satisfies Record<SkillReviewPolicy, TranslationKey>;

export const SkillReviewPolicyRow = ({
  value,
  suggestion,
  pending,
  onChange,
}: {
  value: SkillReviewPolicy;
  suggestion: SkillReviewSuggestion;
  pending: boolean;
  onChange: ((next: SkillReviewPolicy) => void) | undefined;
}) => {
  const t = useTranslations();
  const label = t("knowledge.agentSkills.reviewPolicy");
  return (
    <SettingsRow
      title={label}
      description={
        onChange && suggestion === "deadline" && value === "direct"
          ? t("knowledge.agentSkills.reviewSuggested")
          : undefined
      }
    >
      {onChange ? (
        <Select
          disabled={pending}
          value={value}
          onValueChange={(next) => {
            if (next !== null && next !== value) {
              onChange(next);
            }
          }}
        >
          <SelectTrigger aria-label={label} className="w-fit">
            <SelectValue>{t(POLICY_LABELS[value])}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {Object.entries(POLICY_LABELS).map(([policy, key]) => (
              <SelectItem key={policy} value={policy}>
                {t(key)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : (
        <span className="text-muted-foreground text-sm">
          {t(POLICY_LABELS[value])}
        </span>
      )}
    </SettingsRow>
  );
};

const AccessMedia = ({
  mode,
  option,
}: {
  mode: Mode;
  option: AccessOption;
}) => {
  if (mode === "group") {
    return (
      <ListItemMedia>
        <SkillIcon />
      </ListItemMedia>
    );
  }
  if (option.target.granteeType === "user") {
    return (
      <UserIdentityAvatar
        name={option.name}
        image={option.image}
        className="text-3xs size-8 shrink-0"
      />
    );
  }
  return (
    <ListItemMedia>
      {option.target.granteeType === "organization" ? (
        <SharedWithOrganizationIcon />
      ) : (
        <UsersIcon />
      )}
    </ListItemMedia>
  );
};

const AddAccess = ({
  mode,
  options,
  management,
}: {
  mode: Mode;
  options: AccessOption[];
  management: Management;
}) => {
  const t = useTranslations();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [tier, setTier] = useState<Tier>("view");
  const selected =
    options.find((option) => optionKey(option.target, mode) === selectedKey) ??
    null;
  const prompt =
    mode === "skill"
      ? t("knowledge.agentSkills.accessAdd")
      : t("knowledge.agentSkills.accessChoose");
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-40 flex-1">
        <Combobox<AccessOption>
          disabled={management.pending}
          items={options}
          value={selected}
          isItemEqualToValue={(a, b) =>
            optionKey(a.target, mode) === optionKey(b.target, mode)
          }
          itemToStringLabel={(option) =>
            option.description && option.description !== option.name
              ? `${option.name} (${option.description})`
              : option.name
          }
          onInputValueChange={(_, details) => {
            if (details.reason === "input-change") {
              setSelectedKey(null);
            }
          }}
          filter={(option, query) =>
            matchesComboboxItem(option.name, query) ||
            matchesComboboxItem(option.description, query)
          }
          onValueChange={(option) =>
            setSelectedKey(option ? optionKey(option.target, mode) : null)
          }
        >
          <ComboboxInput
            aria-label={prompt}
            placeholder={prompt}
            showClear={selected !== null}
            clearLabel={t("common.clearSelection")}
            triggerLabel={t("common.showOptions")}
          />
          <ComboboxPopup>
            <ComboboxList>
              {(option: AccessOption) => (
                <ComboboxItem
                  value={option}
                  key={optionKey(option.target, mode)}
                >
                  {option.target.granteeType === "user" ? (
                    <UserIdentity
                      as="span"
                      name={option.name}
                      image={option.image}
                      secondaryText={option.description ?? null}
                    />
                  ) : (
                    <span className="flex min-w-0 items-center gap-2">
                      <AccessMedia mode={mode} option={option} />
                      <span className="flex min-w-0 flex-col">
                        <TruncatedText render={<bdi />}>
                          {option.name}
                        </TruncatedText>
                        {option.description && (
                          <TruncatedText
                            render={<bdi />}
                            className="text-muted-foreground text-xs"
                          >
                            {option.description}
                          </TruncatedText>
                        )}
                      </span>
                    </span>
                  )}
                </ComboboxItem>
              )}
            </ComboboxList>
            <ComboboxEmpty>{t("common.noResults")}</ComboboxEmpty>
          </ComboboxPopup>
        </Combobox>
      </div>
      <TierSelect
        label={t("common.access")}
        value={tier}
        disabled={management.pending}
        onChange={setTier}
      />
      <Button
        disabled={selected === null || management.pending}
        disabledReason={management.pending ? t("common.saving") : prompt}
        onClick={() => {
          if (selected === null) {
            return;
          }
          management.write(
            { type: "set", grant: { ...selected.target, tier } },
            () => {
              setSelectedKey(null);
              setTier("view");
            },
          );
        }}
        size="sm"
        variant="outline"
      >
        {t("common.add")}
      </Button>
    </div>
  );
};

export const SkillAccessList = ({
  reviewPolicy,
  mode,
  grants,
  options,
  management,
}: {
  mode: Mode;
  reviewPolicy?: SkillReviewPolicy | null | undefined;
  grants: readonly ListedGrant[];
  options: AccessOption[];
  management: Management | null;
}) => {
  const t = useTranslations();
  const candidates = new Map(
    options.map((option) => [optionKey(option.target, mode), option]),
  );
  // A grant covering every skill remains a separate, read-only row here.
  // A group can still receive a higher tier for this particular skill.
  const inherited = (grant: SkillGrant) =>
    mode === "skill" && grant.skillId === null;
  const assigned = new Set(
    grants
      .filter((grant) => !inherited(grant))
      .map((grant) => optionKey(grant, mode)),
  );
  const available = options.filter(
    (option) => !assigned.has(optionKey(option.target, mode)),
  );
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {grants.length > 0 && (
        <List>
          {grants.map((grant) => {
            const { tier, granteeName, skillName, ...target } = grant;
            const key = optionKey(target, mode);
            const option = candidates.get(key);
            const readOnly = inherited(grant);
            const name =
              option?.name ||
              (mode === "group" ? skillName : granteeName) ||
              t("common.unknownUser");
            return (
              <SettingsRow
                key={JSON.stringify([key, target.skillId])}
                title={<bdi>{name}</bdi>}
                description={
                  readOnly
                    ? t("knowledge.agentSkills.accessInherited")
                    : option?.description
                }
                media={option && <AccessMedia mode={mode} option={option} />}
              >
                {management && !readOnly ? (
                  <>
                    <TierSelect
                      label={name}
                      value={tier}
                      disabled={management.pending}
                      onChange={(next) =>
                        management.write({
                          type: "set",
                          grant: { ...target, tier: next },
                        })
                      }
                    />
                    <Button
                      aria-label={t("common.removeNamed", { name })}
                      tooltip={t("common.removeNamed", { name })}
                      disabled={management.pending}
                      disabledReason={t("common.saving")}
                      size="icon-xs"
                      variant="ghost"
                      onClick={() =>
                        management.write({ type: "remove", target })
                      }
                    >
                      <XIcon />
                    </Button>
                  </>
                ) : (
                  <span className="text-muted-foreground text-sm">
                    {t(TIER_LABELS[tier])}
                  </span>
                )}
              </SettingsRow>
            );
          })}
        </List>
      )}
      {management && available.length > 0 && (
        <AddAccess mode={mode} options={available} management={management} />
      )}
      <p className="text-muted-foreground text-xs text-pretty">
        {reviewPolicy === "second_admin"
          ? t("knowledge.agentSkills.reviewNotice")
          : t("knowledge.agentSkills.accessHelp")}
      </p>
    </div>
  );
};
