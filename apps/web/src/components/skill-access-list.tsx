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
  ChevronDownIcon,
  SearchIcon,
  SharedWithOrganizationIcon,
  SkillIcon,
  UsersIcon,
  XIcon,
} from "@stll/ui/icons";
import { List, ListItemMedia } from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";

import { matchesComboboxItem } from "@/components/combobox-filter.logic";
import { SharingRows, SkillAccessRow } from "@/components/skill-access-row";
import type { AccessConflict } from "@/components/skill-access-selection.logic";
import {
  type SkillAccessGroup,
  skillGrantLabels,
} from "@/components/skill-grant-labels.logic";
import { UserIdentity, UserIdentityAvatar } from "@/components/user-avatar";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";
import type {
  GrantCommand,
  GrantTarget,
  ListedGrant,
  SkillGrant,
} from "@/lib/knowledge/skill-access";

type Tier = SkillGrant["tier"];
const TIER_LABELS = {
  admin: "organization.roles.admin",
  edit: "knowledge.agentSkills.accessEdit",
  view: "knowledge.agentSkills.accessView",
} as const satisfies Record<Tier, TranslationKey>;
const TIERS_FROM_HIGHEST = keysOf(TIER_LABELS);

type AccessOption = {
  target: GrantTarget;
  name: string;
  description?: string | undefined;
  fixed?: boolean;
  implicitAdmin?: boolean;
  image?: string | null | undefined;
};
type Management = {
  pending: boolean;
  staged?: boolean;
  organizationManager?: boolean;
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

const DESCRIPTIONS = {
  admin: "knowledge.agentSkills.accessAdminHelp",
  edit: "knowledge.agentSkills.accessEditHelp",
  view: "knowledge.agentSkills.accessViewHelp",
} as const satisfies Record<Tier, TranslationKey>;

const AccessMenu = ({
  name,
  grant,
  effective,
  management,
}: {
  name: string;
  grant: SkillGrant;
  effective: Tier;
  management: Management;
}) => {
  const t = useTranslations();
  const { tier, ...target } = grant;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            disabled={management.pending}
            disabledReason={t("common.saving")}
            aria-label={name}
          />
        }
      >
        {t(TIER_LABELS[effective])}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end" className="w-80 max-w-[calc(100vw-2rem)]">
        <MenuRadioGroup value={tier}>
          {TIERS_FROM_HIGHEST.map((level) => (
            <MenuRadioItem
              closeOnClick
              key={level}
              value={level}
              onClick={() =>
                management.write({
                  type: "set",
                  grant: { ...target, tier: level },
                })
              }
            >
              <span className="block font-medium">{t(TIER_LABELS[level])}</span>
              <span className="text-muted-foreground block text-xs text-pretty">
                {t(DESCRIPTIONS[level])}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={() => management.write({ type: "remove", target })}>
          {t("common.removeAccess")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

const TierSelect = ({
  label,
  value,
  effective = value,
  disabled,
  onChange,
}: {
  label: string;
  value: Tier;
  effective?: Tier;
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
      <SelectTrigger aria-label={label} className="w-auto max-w-36">
        <SelectValue>{t(TIER_LABELS[effective])}</SelectValue>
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
          onValueChange={(option) => {
            if (management.staged && option) {
              management.write({
                type: "set",
                grant: { ...option.target, tier: "view" },
              });
              return;
            }
            setSelectedKey(option ? optionKey(option.target, mode) : null);
          }}
        >
          <ComboboxInput
            aria-label={prompt}
            placeholder={prompt}
            showClear={selected !== null}
            clearLabel={t("common.clearSelection")}
            startAddon={management.staged ? <SearchIcon /> : undefined}
            showTrigger={!management.staged}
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
      {!management.staged && (
        <>
          {" "}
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
        </>
      )}
    </div>
  );
};

const NO_GROUPS: readonly SkillAccessGroup[] = [];
const PENDING_ROWS = [0, 1, 2] as const;

export const SkillAccessPending = ({ mode }: { mode: Mode }) => {
  const t = useTranslations();
  return (
    <>
      <span className="sr-only" role="status">
        {t("common.loading")}
      </span>
      <List>
        {PENDING_ROWS.map((index) => (
          <ListItemSkeleton
            index={index}
            key={index}
            media={mode === "skill"}
            trailing="text"
          />
        ))}
      </List>
    </>
  );
};

type Resolution = {
  conflicts: AccessConflict[];
  projected: readonly SkillGrant[];
  choose: (item: AccessConflict, choice: "mine" | "current") => void;
};

const AccessDecision = ({
  conflict,
  choose,
  name,
  detail,
  inherited,
}: {
  detail: string | undefined;
  inherited: string | null;
  conflict: AccessConflict;
  choose: Resolution["choose"];
  name: string;
}) => {
  const t = useTranslations();
  const label = (tier: Tier | null) =>
    tier === null
      ? t("knowledge.agentSkills.share.noDirect")
      : t(TIER_LABELS[tier]);
  const { change, current } = conflict;
  const choice =
    change.tier === null ? t("common.removeAccess") : label(change.tier);
  return (
    <li className="flex flex-col gap-3 py-3 text-sm first:pt-0 last:pb-0">
      <p role="alert" className="wrap-anywhere">
        {t("knowledge.agentSkills.share.directChanged", {
          name,
          before: label(change.previous),
          current: label(current),
          choice,
        })}
      </p>
      {detail && (
        <bdi className="text-muted-foreground text-xs wrap-anywhere">
          {detail}
        </bdi>
      )}
      {inherited && (
        <p className="text-muted-foreground text-sm wrap-anywhere">
          {inherited}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => choose(conflict, "current")}
        >
          {t("knowledge.agentSkills.share.useCurrent", {
            level: label(current),
          })}
        </Button>
        {current !== change.tier && (
          <Button size="sm" onClick={() => choose(conflict, "mine")}>
            {change.tier === null
              ? choice
              : t("knowledge.agentSkills.share.keepChange", { level: choice })}
          </Button>
        )}
      </div>
    </li>
  );
};

export const SkillAccessList = ({
  mode,
  grants,
  groups = NO_GROUPS,
  options,
  management,
  currentUserId,
  resolution,
}: {
  resolution?: Resolution | undefined;
  currentUserId?: string;
  mode: Mode;
  grants: readonly ListedGrant[];
  groups?: readonly SkillAccessGroup[];
  options: AccessOption[];
  management: Management | null;
}) => {
  const t = useTranslations();
  const candidates = new Map(
    options.map((option) => [optionKey(option.target, mode), option]),
  );
  if (resolution) {
    // Include a parallel Can see grant even when it equals the lowest level.
    const display = skillGrantLabels(resolution.projected, groups);
    return (
      <SharingRows>
        {resolution.conflicts.map((conflict) => {
          const target = { ...conflict.change, skillId: null };
          const key = optionKey(target, mode);
          const option = candidates.get(key);
          const other = display({ ...target, tier: "view" }, true);
          const source = other.source;
          let via = null;
          if (option?.implicitAdmin) {
            via = t("knowledge.agentSkills.accessOwners");
          } else if (source?.kind === "group") {
            via = source.name;
          } else if (source?.kind === "allSkills") {
            via = t("knowledge.agentSkills.accessAll");
          } else if (source?.kind === "organization") {
            via = t("knowledge.skills.form.scopeTeam");
          }
          return (
            <AccessDecision
              key={key}
              conflict={conflict}
              choose={resolution.choose}
              detail={option?.description}
              inherited={
                via
                  ? t("knowledge.agentSkills.share.parallelAccess", {
                      source: via,
                      level: t(
                        TIER_LABELS[
                          option?.implicitAdmin ? "admin" : other.tier
                        ],
                      ),
                    })
                  : null
              }
              name={option?.name ?? conflict.name ?? t("common.unknownUser")}
            />
          );
        })}
      </SharingRows>
    );
  }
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
    (option) =>
      !option.fixed &&
      !option.implicitAdmin &&
      !assigned.has(optionKey(option.target, mode)),
  );
  // Show the current person first, then the people to ask about access.
  // In a group, the grant on all skills comes before the single ones.
  const place = (grant: SkillGrant) =>
    (mode === "group" && grant.skillId === null) ||
    (currentUserId !== undefined && grant.granteeUserId === currentUserId)
      ? -1
      : TIERS_FROM_HIGHEST.indexOf(grant.tier);
  const display = skillGrantLabels(grants, groups);
  const admins = grants.filter((grant) => grant.tier === "admin");
  const lastAdmin =
    management?.staged && !management.organizationManager && admins.length === 1
      ? admins.at(0)
      : undefined;
  const fixed = (grant: ListedGrant, option?: AccessOption) =>
    inherited(grant) || option?.fixed || grant === lastAdmin;
  const grantDetail = (grant: ListedGrant, option?: AccessOption) => {
    if (inherited(grant)) {
      return t("knowledge.agentSkills.accessInherited");
    }
    if (grant === lastAdmin) {
      return t("errors.apiCodes.skillAccessLastAdmin");
    }
    return option?.description;
  };
  const owners = currentUserId !== undefined;
  const GrantList = owners ? SharingRows : List;
  const shown = grants.toSorted((a, b) => place(a) - place(b));
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {management?.staged && available.length > 0 && (
        <AddAccess mode={mode} options={available} management={management} />
      )}
      {(shown.length > 0 || owners) && (
        <GrantList>
          {shown.map((grant) => {
            const { tier, granteeName, skillName, ...target } = grant;
            const key = optionKey(target, mode);
            const option = candidates.get(key);
            const readOnly = fixed(grant, option);
            const name =
              option?.name ||
              (mode === "group" ? skillName : granteeName) ||
              t("common.unknownUser");
            const effective = mode === "skill" ? display(grant) : undefined;
            const level = option?.implicitAdmin
              ? "admin"
              : (effective?.tier ?? tier);
            const via = effective?.source;
            let source = null;
            if (option?.implicitAdmin && !readOnly) {
              source = t("knowledge.agentSkills.accessOwners");
            } else if (via?.kind === "group") {
              source = via.name;
            } else if (via?.kind === "organization") {
              source = t("knowledge.skills.form.scopeTeam");
            } else if (via?.kind === "allSkills") {
              source = t("knowledge.agentSkills.accessAll");
            }
            const detail = grantDetail(grant, option);
            return (
              <SkillAccessRow
                flush={owners}
                key={JSON.stringify([key, target.skillId])}
                name={name}
                detail={
                  source && level !== tier
                    ? t("knowledge.agentSkills.accessThrough", {
                        source,
                        level: t(TIER_LABELS[tier]),
                      })
                    : detail
                }
                // In a group every row is a skill, so an icon says nothing.
                media={
                  mode === "skill" &&
                  option && <AccessMedia mode={mode} option={option} />
                }
              >
                <AccessControl
                  name={name}
                  grant={{ ...target, tier }}
                  effective={level}
                  management={readOnly ? null : management}
                />
              </SkillAccessRow>
            );
          })}
          {owners && (
            <SkillAccessRow
              flush
              media={
                <ListItemMedia>
                  <UsersIcon />
                </ListItemMedia>
              }
              name={t("knowledge.agentSkills.accessOwners")}
            >
              <span className="text-sm">{t("organization.roles.admin")}</span>
            </SkillAccessRow>
          )}
        </GrantList>
      )}
      {management && !management.staged && available.length > 0 && (
        <AddAccess mode={mode} options={available} management={management} />
      )}
      {!management?.staged && (
        <p className="text-muted-foreground text-xs text-pretty">
          {t("knowledge.agentSkills.accessHelp")}
        </p>
      )}
    </div>
  );
};

const AccessControl = ({
  name,
  grant,
  effective,
  management,
}: {
  name: string;
  grant: SkillGrant;
  effective: Tier;
  management: Management | null;
}) => {
  const t = useTranslations();
  if (!management) {
    return (
      <span className="text-muted-foreground text-sm">
        {t(TIER_LABELS[effective])}
      </span>
    );
  }
  if (management.staged) {
    return (
      <AccessMenu
        name={name}
        grant={grant}
        effective={effective}
        management={management}
      />
    );
  }
  const { tier, ...target } = grant;
  return (
    <>
      <TierSelect
        label={name}
        value={tier}
        effective={effective}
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
        onClick={() => management.write({ type: "remove", target })}
      >
        <XIcon />
      </Button>
    </>
  );
};
