import { useId } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ContextMenu, type ContextMenuAction } from "@stll/ui/context-menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CostBadge,
  FirstPartyMark,
  ManualInvocationBadge,
  SetupBadge,
  SkillBindingBadge,
} from "@/components/catalogue/catalogue-badges";
import { CatalogueEntryIcon } from "@/components/catalogue/catalogue-entry-icon";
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
  iconUrl?: string | null | undefined;
  jurisdictions: readonly string[];
  /** An installed skill's invocation; only `manual` shows a badge. */
  invocation?: "auto" | "manual" | null | undefined;
  /** What an installed skill is bound to; a bound skill shows a badge. */
  binding?: "matter" | "client" | null | undefined;
};

type CatalogueRowProps = {
  display: CatalogueRowDisplay;
  focused: boolean;
  onFocus: () => void;
  /**
   * Right-aligned action area in the title row. Callers render their
   * Add/Remove/Install/Loading affordances here. Title row reserves a
   * button-sized min-height so swaps don't reflow neighbouring rows.
   */
  actions?: React.ReactNode;
  contextActions?: readonly ContextMenuAction[];
  /** A short line under the description, such as why chat hides a skill. */
  notice?: string | undefined;
  /**
   * Optional decorative variant for the unfocused state (e.g. onboarding
   * uses a slightly highlighted background when an entry is "selected"
   * but not focused). Settings doesn't need this.
   */
  accentWhenUnfocused?: boolean;
};

const EMPTY_CONTEXT_ACTIONS: readonly ContextMenuAction[] = [];

export const CatalogueRow = ({
  display,
  focused,
  onFocus,
  actions,
  contextActions = EMPTY_CONTEXT_ACTIONS,
  notice,
  accentWhenUnfocused = false,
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
    <ContextMenu actions={contextActions}>
      {/* The card is not a control: its name is the button, whose hit area
          stretches over the card (::after), and the actions and badges sit
          above that area as siblings, never inside it. The card is the
          group its actions belong to, named by the entry. */}
      <div
        aria-labelledby={nameId}
        className={cn(
          "relative flex items-start gap-3 rounded-lg border p-3 text-start",
          focused && "border-foreground bg-accent/60 ring-foreground/20 ring-1",
          !focused &&
            accentWhenUnfocused &&
            "border-foreground-disabled bg-accent/20",
          !focused && !accentWhenUnfocused && "border-border hover:bg-muted/40",
        )}
        role="group"
      >
        <CatalogueEntryIcon
          className="mt-0.5 shrink-0"
          icon={display.icon}
          iconUrl={display.iconUrl ?? null}
          kind={display.kind}
          size={24}
          slug={display.slug}
          tone="muted"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex min-h-7 items-center gap-2 sm:min-h-6">
            <Button
              aria-pressed={focused}
              className="static after:absolute after:inset-0"
              onClick={onFocus}
              variant="plain"
            >
              <span className="text-sm font-medium" dir="auto" id={nameId}>
                {displayName}
              </span>
            </Button>
            {isFirstParty && (
              <span className="relative z-10 flex">
                <FirstPartyMark />
              </span>
            )}
            <div className="relative z-10 ms-auto flex items-center gap-2">
              {actions}
            </div>
          </div>
          {description.length > 0 && (
            // Above the card's hit area, so a cut description still shows
            // in full on hover; only the text's own width leaves it.
            <TruncatedText
              className="text-muted-foreground relative z-10 w-fit max-w-full text-xs"
              dir="auto"
              render={<p />}
            >
              {description}
            </TruncatedText>
          )}
          {notice !== undefined && (
            <p className="text-muted-foreground text-xs" dir="auto">
              {notice}
            </p>
          )}
          {/* Above the card's hit area so the badges keep their tooltips;
              the gaps between them still reach it. */}
          <div className="pointer-events-none relative z-10 flex flex-wrap items-center gap-1.5 *:pointer-events-auto">
            <CostBadge cost={display.cost} />
            <SetupBadge setup={display.setup} />
            {display.invocation === "manual" && <ManualInvocationBadge />}
            <SkillBindingBadge binding={display.binding ?? null} />
            {display.jurisdictions.length > 0 && (
              <div className="ms-auto flex flex-wrap items-center gap-1.5">
                {display.jurisdictions.map((code) => (
                  <span
                    className="bg-muted text-muted-foreground inline-flex items-center rounded-md px-1.5 py-0.5 text-xs"
                    key={code}
                  >
                    {code}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </ContextMenu>
  );
};
