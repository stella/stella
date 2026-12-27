import { useId } from "react";

import { useTranslations } from "use-intl";

import type { SkillIconName } from "@stll/api-contract/skill-icon";
import { Button } from "@stll/ui/button";
import {
  type EntityAction,
  EntityActions,
  EntityActionsButton,
} from "@stll/ui/entity-actions";
import {
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
} from "@stll/ui/list";

import {
  CostBadge,
  FirstPartyMark,
  ManualInvocationBadge,
  SetupBadge,
  SkillBindingBadge,
} from "@/components/catalogue/catalogue-badges";
import { CatalogueEntryTile } from "@/components/catalogue/catalogue-entry-icon";
import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
} from "@/components/catalogue/native-tool-label";

/**
 * Minimal display fields shared by onboarding (`LoadedCatalogueEntry`)
 * and settings (`CatalogueEntry`). Callers map their domain entry into
 * this shape, then layer surface-specific action buttons via `actions`.
 */
export type CatalogueRowDisplay = {
  slug: string;
  kind: "skill" | "mcp" | "native-tool";
  displayName: string;
  description: string;
  author: string;
  cost: "free" | "paid" | null;
  setup: "none" | "account" | "api-key";
  icon: string | null;
  /** The icon an installed skill was given. */
  skillIcon?: SkillIconName | null | undefined;
  iconUrl?: string | null | undefined;
  jurisdictions: readonly string[];
  /** An installed skill's invocation; only `manual` shows a badge. */
  invocation?: "auto" | "manual" | null | undefined;
  /** What an installed skill is bound to; a bound skill shows a badge. */
  binding?: "matter" | "client" | null | undefined;
  /** Recommended to the organization and not added yet. */
  isRecommended?: boolean | undefined;
};

/** A row either selects its entry on this page or links to the entry's own. */
type CatalogueRowOpening =
  | {
      focused: boolean;
      onFocus: () => void;
      link?: undefined;
    }
  | {
      link: React.ReactElement;
      focused?: undefined;
      onFocus?: undefined;
    };

type CatalogueRowProps = CatalogueRowOpening & {
  display: CatalogueRowDisplay;
  /** The entry's state or its one direct action, such as Add. */
  actions?: React.ReactNode;
  /** What else can be done with the entry: its "…" button and right-click. */
  menuActions?: readonly EntityAction[];
  /** A short line under the description, such as why chat hides a skill. */
  notice?: string | undefined;
};

const EMPTY_MENU_ACTIONS: readonly EntityAction[] = [];

/** One tool or skill in a `List`: what it is, then its state or action. */
export const CatalogueRow = ({
  display,
  focused = false,
  onFocus,
  link,
  actions,
  menuActions = EMPTY_MENU_ACTIONS,
  notice,
}: CatalogueRowProps) => {
  const t = useTranslations();
  const isFirstParty = display.author === "stella";
  const labelKey = nativeToolLabelKey({
    slug: display.slug,
    kind: display.kind,
  });
  const displayName = labelKey ? t(labelKey) : display.displayName;
  const descriptionKey = nativeToolDescriptionKey({
    slug: display.slug,
    kind: display.kind,
  });
  const description = descriptionKey ? t(descriptionKey) : display.description;
  const nameId = useId();

  return (
    <EntityActions
      actions={menuActions}
      heading={displayName}
      label={t("common.actions")}
    >
      {/* The row is not a control: its name is the button, whose hit area
          stretches over the row (::after), and the actions and badges sit
          above that area as siblings, never inside it. The row is the
          group its actions belong to, named by the entry. */}
      <ListItem
        aria-labelledby={nameId}
        className="relative"
        layout="inline"
        role="group"
        surface={focused ? "current" : "pressable"}
      >
        <CatalogueEntryTile
          icon={display.icon}
          iconUrl={display.iconUrl ?? null}
          kind={display.kind}
          skillIcon={display.skillIcon ?? null}
          slug={display.slug}
        />
        <ListItemContent>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <Button
              aria-pressed={link === undefined ? focused : undefined}
              className="static min-w-0 after:absolute after:inset-0"
              onClick={onFocus}
              render={link}
              variant="plain"
            >
              <span className="text-sm font-medium" dir="auto" id={nameId}>
                {displayName}
              </span>
            </Button>
            {/* Above the row's hit area so the marks keep their tooltips. */}
            <span className="relative z-10 flex flex-wrap items-center gap-1.5">
              {display.isRecommended === true && (
                <span className="text-muted-foreground text-xs">
                  {t("common.recommended")}
                </span>
              )}
              {isFirstParty && <FirstPartyMark />}
              {/* Free is the rule, so only a price is worth a badge. */}
              {display.cost === "paid" && <CostBadge cost={display.cost} />}
              <SetupBadge setup={display.setup} />
              {display.invocation === "manual" && <ManualInvocationBadge />}
              <SkillBindingBadge binding={display.binding ?? null} />
              {display.jurisdictions.length > 0 && (
                <span className="text-muted-foreground text-xs sm:hidden">
                  {display.jurisdictions.join(", ")}
                </span>
              )}
            </span>
          </div>
          {description.length > 0 && (
            // Above the row's hit area, so a cut description still shows
            // in full on hover; only the text's own width leaves it.
            <ListItemDescription
              className="relative z-10 w-fit max-w-full"
              variant="paragraph"
            >
              {description}
            </ListItemDescription>
          )}
          {notice !== undefined && (
            <ListItemDescription variant="paragraph">
              {notice}
            </ListItemDescription>
          )}
        </ListItemContent>
        <ListItemActions className="relative z-10">
          {display.jurisdictions.length > 0 && (
            <span className="text-muted-foreground hidden text-xs sm:inline">
              {display.jurisdictions.join(", ")}
            </span>
          )}
          {actions}
          <EntityActionsButton />
        </ListItemActions>
      </ListItem>
    </EntityActions>
  );
};
