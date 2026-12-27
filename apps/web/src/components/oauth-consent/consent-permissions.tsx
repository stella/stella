import { useState } from "react";
import type { ComponentType } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  canSwitchOAuthScopeGroups,
  isSwitchableOAuthScopeGroup,
  keptOAuthScopes,
  type OAuthScopeGroup,
  type SwitchableOAuthScopeGroup,
} from "@stll/api-contract/oauth-consent-scopes";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { SwitchFace } from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import {
  BlocksIcon,
  ChevronRightIcon,
  EyeIcon,
  PencilIcon,
  PlugIcon,
} from "@stll/ui/icons";
import { Switch } from "@stll/ui/switch";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import type { TranslationKey } from "@/i18n/types";
import {
  groupOAuthScopeDisplayEntries,
  type OAuthScopeDisplayEntry,
  toOAuthScopeDisplayEntries,
  translateOAuthScopeEntry,
  translateOAuthScopeSummary,
} from "@/lib/oauth-scopes";

import { ConsentPermissionsLayout } from "./consent-step.pending";
import { PermissionRow } from "./permission-row";

const PERMISSION_ROW_ORDER: readonly OAuthScopeGroup[] = [
  "read",
  "change",
  "use",
  "other",
];
const PERMISSION_ROWS = {
  read: { icon: EyeIcon, label: "consent.canRead" },
  change: { icon: PencilIcon, label: "consent.canChange" },
  use: { icon: BlocksIcon, label: "consent.canUse" },
  other: { icon: PlugIcon, label: "consent.otherPermissions" },
} as const satisfies Record<
  OAuthScopeGroup,
  { icon: ComponentType; label: TranslationKey }
>;

const STAY_SIGNED_IN = "consent.summaryStaySignedIn" satisfies TranslationKey;

/** The entries a row speaks for: staying signed in needs no row of its own. */
const rowEntries = (entries: readonly OAuthScopeDisplayEntry[]) =>
  entries.filter(
    (entry) => entry.type === "unknown" || entry.summary !== STAY_SIGNED_IN,
  );

/** The items are nouns that also stand inside other sentences. */
const sentenceStart = (line: string, locale: string) =>
  `${line.charAt(0).toLocaleUpperCase(locale)}${line.slice(1)}`;

/** What changing includes beyond the ordinary, as far as the app asks for it. */
const changeLineOf = (scopes: readonly string[]) => {
  const organization = scopes.includes("stella:admin_write");
  const credits = scopes.includes("stella:knowledge_write");
  if (organization && credits) {
    return "consent.changeLineBoth" satisfies TranslationKey;
  }
  if (organization) {
    return "consent.changeLineOrganization" satisfies TranslationKey;
  }
  return credits
    ? ("consent.changeLineCredits" satisfies TranslationKey)
    : ("consent.changeLine" satisfies TranslationKey);
};

/** The entries in their short words, as a row's line of its own. */
export const usePermissionItems = () => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useMessageLocale();
  return (entries: readonly OAuthScopeDisplayEntry[]): string =>
    format.list(
      entries.map((entry, index) => {
        const words = translateOAuthScopeSummary(t, entry);
        // An unknown permission stays exactly as it was asked for.
        return index === 0 && entry.type === "known"
          ? sentenceStart(words, locale)
          : words;
      }),
    );
};

const isSensitive = (entry: OAuthScopeDisplayEntry) =>
  entry.type === "known" && entry.sensitive;

/** Up to this many things a change row names each; more read as everything. */
const NAMED_CHANGES_MAX = 3;

const usePermissionLines = (scopes: readonly string[]) => {
  const t = useTranslations();
  const permissionItems = usePermissionItems();
  return (
    group: OAuthScopeGroup,
    entries: readonly OAuthScopeDisplayEntry[],
  ): string[] => {
    const sensitive = entries.filter(isSensitive);
    if (sensitive.length === 0) {
      return [permissionItems(entries)];
    }
    switch (group) {
      case "change":
        return entries.length > NAMED_CHANGES_MAX
          ? [t(changeLineOf(scopes))]
          : [permissionItems(entries), t(changeLineOf(scopes))];
      case "use": {
        // Deleting and credits are said of what they belong to only.
        const plain = entries.filter((entry) => !isSensitive(entry));
        const line = t("consent.useLine", {
          items: permissionItems(sensitive),
        });
        return plain.length === 0 ? [line] : [line, permissionItems(plain)];
      }
      case "read":
      case "other":
        return [permissionItems(entries)];
      default:
        group satisfies never;
        return panic("Unhandled permission group");
    }
  };
};

export type ScopeSwitches = {
  disabled: boolean;
  onSwitch: (group: SwitchableOAuthScopeGroup, on: boolean) => void;
  /** Whether some start off, which the page then explains. */
  startOff: boolean;
  switchedOff: ReadonlySet<SwitchableOAuthScopeGroup>;
  verified: boolean;
};

/**
 * What the app gets, in two to four plain rows, and every permission behind
 * one press. A row has a switch only where leaving it out makes the server
 * grant less; the full list always shows what is granted as things stand.
 */
export const ConsentPermissions = ({
  scopes,
  switches,
}: {
  scopes: readonly string[];
  /** Null until the server has said how the switches start. */
  switches: ScopeSwitches | null;
}) => {
  const t = useTranslations();
  const lines = usePermissionLines(scopes);
  const groups = groupOAuthScopeDisplayEntries(
    toOAuthScopeDisplayEntries(scopes),
  );
  const controlOf = (group: OAuthScopeGroup, title: string) => {
    if (!isSwitchableOAuthScopeGroup(group)) {
      return undefined;
    }
    if (switches === null) {
      return <SwitchFace />;
    }
    if (!canSwitchOAuthScopeGroups({ scopes, verified: switches.verified })) {
      return undefined;
    }
    return (
      <Switch
        aria-label={title}
        checked={!switches.switchedOff.has(group)}
        disabled={switches.disabled}
        disabledReason={t("consent.savingDecision")}
        onCheckedChange={(on) => {
          switches.onSwitch(group, on);
        }}
      />
    );
  };
  const row = (group: OAuthScopeGroup) => {
    const entries = rowEntries(groups[group]);
    if (entries.length === 0) {
      return null;
    }
    const { icon, label } = PERMISSION_ROWS[group];
    const title = t(label);
    return (
      <PermissionRow
        control={controlOf(group, title)}
        icon={icon}
        key={group}
        line={lines(group, entries).map((line) => (
          <span className="block" key={line}>
            {line}
          </span>
        ))}
        title={title}
      />
    );
  };
  return (
    <ConsentPermissionsLayout
      all={
        <AllPermissions
          scopes={
            switches === null
              ? scopes
              : keptOAuthScopes({ ...switches, scopes })
          }
        />
      }
      note={
        switches?.startOff === true
          ? t(
              switches.verified
                ? "consent.switchesAsGranted"
                : "consent.switchesStartOff",
            )
          : undefined
      }
      rows={PERMISSION_ROW_ORDER.map(row)}
    />
  );
};

const AllPermissions = ({ scopes }: { scopes: readonly string[] }) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const entries = toOAuthScopeDisplayEntries(scopes);
  const groups = groupOAuthScopeDisplayEntries(entries);
  return (
    // Kept in the page while closed and revealed by find-in-page, so the full
    // grant can be searched before it is approved.
    <Collapsible
      data-slot="consent-permissions"
      onOpenChange={setOpen}
      open={open}
    >
      <CollapsibleTrigger
        render={<Button className="flex min-h-11 w-full" variant="plain" />}
      >
        <span className="text-muted-foreground hover:text-foreground flex items-center gap-1 text-sm">
          <DirectionalIcon
            className={cn(
              "size-4 shrink-0 transition-transform",
              open && "rotate-90",
            )}
            flip={!open}
            icon={ChevronRightIcon}
          />
          {t("consent.showAllPermissions", { count: entries.length })}
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <div className="flex flex-col gap-4 pt-1 pb-2 text-sm">
          {PERMISSION_ROW_ORDER.map((group) =>
            groups[group].length > 0 ? (
              <section key={group} className="flex flex-col gap-2">
                <Heading level={2} variant="label">
                  {t(PERMISSION_ROWS[group].label)}
                </Heading>
                <ul className="flex flex-col gap-2">
                  {groups[group].map((entry) => (
                    <li
                      className="flex items-start gap-2"
                      key={entry.type === "known" ? entry.label : entry.scope}
                    >
                      <span
                        aria-hidden="true"
                        className="bg-muted-foreground mt-2 size-1 shrink-0 rounded-full"
                      />
                      <ScopeLabel entry={entry} />
                    </li>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};

const ScopeLabel = ({ entry }: { entry: OAuthScopeDisplayEntry }) => {
  const t = useTranslations();

  return <bdi>{translateOAuthScopeEntry(t, entry)}</bdi>;
};
