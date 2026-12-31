import { createContext, use } from "react";
import type { ReactElement, ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  SearchFieldFace,
} from "@stll/ui/control-face";
import { ChevronDownIcon, SearchIcon } from "@stll/ui/icons";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { usePendingCache } from "@/components/pending-cache";
import { PendingNamesScope, PendingText } from "@/components/pending-text";
import { cachedManagementAccess } from "@/lib/organization/cached-permissions.logic";
import { SETTINGS_ENTRY_ICONS } from "@/routes/_protected.settings/-components/settings-shell/settings-icons.logic";
import { SETTINGS_MENU } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type { SettingsMenuEntry } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";

/*
 * The settings area's chrome, drawn by both phases
 * (`./settings-map.logic.ts` lists the menu's entries, `./settings-nav.ts`
 * decides which of them a member sees): the layout of the narrow-screen menu row, the navigation column and the
 * content column, and the classes their rows use. `SettingsShell` fills it
 * with the live menu, links and scroll areas. A settings page's pending view
 * wraps itself in `SettingsPagePending`: inside the live shell (a navigation
 * between settings pages) that is the page alone; drawn by the cold-load
 * frame, before the shell mounts, it is the page inside this chrome in its
 * pending phase, so the content column is where the shell will put it. An
 * organization page names its area, so that chrome also holds the
 * organization's sections (only organization managers reach those pages).
 */

/**
 * Which part of the settings area a page belongs to: an organization page's
 * chrome also holds the organization's sections.
 */
type SettingsArea = "account" | "organization";

/** A navigation row. */
export const SETTINGS_NAV_ITEM_CLASS = cn(
  "hover:bg-sidebar-accent/60 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden",
  "focus-visible:ring-ring focus-visible:ring-2",
);

/** A navigation section's caption. */
export const SETTINGS_NAV_SECTION_LABEL_CLASS =
  "text-muted-foreground px-2 py-1 text-xs font-medium";

/** The navigation's sections, stacked. */
export const SETTINGS_NAV_CLASS = "flex flex-col gap-4 p-3";

/** One navigation section: its caption over its rows. */
export const SETTINGS_NAV_SECTION_CLASS = "flex flex-col gap-1";

/** The content column's scroll area: the space the navigation leaves. */
const SETTINGS_CONTENT_SCROLL_CLASS = "min-h-0 min-w-0 flex-1";

type SettingsShellLayoutProps = {
  /** The narrow-screen menu that stands for the navigation column. */
  mobileMenu: ReactNode;
  /** The navigation column's content (its scroll area). */
  nav: ReactNode;
  /** The content column (its scroll area). */
  children: ReactNode;
};

/** The settings area's three regions, in both phases. */
export const SettingsShellLayout = ({
  children,
  mobileMenu,
  nav,
}: SettingsShellLayoutProps) => (
  <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
    <div className="shrink-0 border-b p-3 md:hidden">{mobileMenu}</div>
    <div className="bg-muted-subtle hidden w-60 shrink-0 border-e md:block">
      {nav}
    </div>
    {children}
  </div>
);

/** The page column inside the content scroll area. */
export const SettingsContent = ({ children }: { children: ReactNode }) => (
  <section className="flex min-w-0 flex-col">
    {/* Every page shares the reading column; a page whose header asks for a
        table's room gets it. Both start at the same height. */}
    <div className="mx-auto flex w-full max-w-(--rows-max-width) flex-col gap-8 px-4 py-6 has-[>[data-settings-layout=table]]:max-w-5xl md:has-[>[data-settings-layout=table]]:px-6">
      {children}
    </div>
  </section>
);

/** The search field's place at the top of the navigation column. */
export const SETTINGS_NAV_SEARCH_CLASS = "p-3 pb-0";

/** The phone's one line: the menu, then the button that opens the search. */
export const SETTINGS_PHONE_MENU_CLASS = "flex items-center gap-2";

// The rows a page's audience always sees: the gated rows depend on the
// member's role and the organization's features, which the frame does not
// know yet, so they join once the shell mounts.
const PENDING_MENU = SETTINGS_MENU.map(({ entries, id, labelKey }) => {
  const all: readonly SettingsMenuEntry[] = entries;
  return {
    id,
    labelKey,
    entries: all.flatMap((entry) => ("gate" in entry ? [] : [entry])),
  };
});

/** Whether an area's names wait: an organization page's address may be opened
 *  by a member who is about to be sent away from it. */
const useNamesWithheld = (area: SettingsArea): boolean => {
  const cache = usePendingCache();
  return (
    area === "organization" &&
    (cache === null || !cachedManagementAccess(cache))
  );
};

/** The menu before the member is known: the rows its audience sees, at rest.
 *  The organization's stay nameless until the member is known to manage it. */
export const SettingsNavPending = ({ area }: { area: SettingsArea }) => {
  const organizationWithheld = useNamesWithheld("organization");
  return (
    <div className={SETTINGS_NAV_CLASS}>
      {PENDING_MENU.filter(({ id }) => id === "you" || area === id).map(
        ({ entries, id, labelKey }) => {
          const withheld = id === "organization" && organizationWithheld;
          return (
            <PendingNamesScope key={id} withheld={withheld}>
              <div className={SETTINGS_NAV_SECTION_CLASS}>
                <div className={SETTINGS_NAV_SECTION_LABEL_CLASS}>
                  <PendingText barClassName="w-16" id={labelKey} />
                </div>
                {entries.map((entry) => {
                  const Icon = SETTINGS_ENTRY_ICONS[entry.to];
                  return (
                    <span className={SETTINGS_NAV_ITEM_CLASS} key={entry.to}>
                      {withheld ? (
                        <InlineSkeleton className="size-4" />
                      ) : (
                        <Icon className="size-4" />
                      )}
                      <span>
                        <PendingText barClassName="w-20" id={entry.labelKey} />
                      </span>
                    </span>
                  );
                })}
              </div>
            </PendingNamesScope>
          );
        },
      )}
    </div>
  );
};

/** The phone's menu button before the member is known. */
export const SettingsPhoneMenuPending = () => (
  <ButtonFace
    className="min-w-0 flex-1 justify-between"
    size="default"
    variant="outline"
  >
    <FaceLabelPending className="w-24" />
    <ChevronDownIcon className="size-4 shrink-0" />
  </ButtonFace>
);

/** The settings chrome with the page's pending view in its content column. */
const SettingsShellPending = ({
  area,
  children,
}: {
  area: SettingsArea;
  children: ReactNode;
}) => (
  <SettingsShellLayout
    mobileMenu={
      <div className={SETTINGS_PHONE_MENU_CLASS}>
        <SettingsPhoneMenuPending />
        <ButtonFace size="icon" variant="outline">
          <SearchIcon />
        </ButtonFace>
      </div>
    }
    nav={
      <div className="h-full overflow-hidden">
        <div className={SETTINGS_NAV_SEARCH_CLASS}>
          <SearchFieldFace>
            <PendingText barClassName="w-28" id="settings.menu.search" />
          </SearchFieldFace>
        </div>
        <SettingsNavPending area={area} />
      </div>
    }
  >
    <div className={cn(SETTINGS_CONTENT_SCROLL_CLASS, "overflow-hidden")}>
      <SettingsContent>{children}</SettingsContent>
    </div>
  </SettingsShellLayout>
);

// Whether the live settings shell is above: its content column already holds
// the page.
const SettingsChromeContext = createContext(false);

/** Marks the live shell's content column (`SettingsShell`). */
export const SettingsChromeScope = ({ children }: { children: ReactNode }) => (
  <SettingsChromeContext value>{children}</SettingsChromeContext>
);

/**
 * A settings page's pending view: the page alone inside the live shell, and
 * the page inside the shell's pending chrome where the shell is not mounted
 * yet (the cold-load frame), so the page sits in the same column either way.
 */
export const SettingsPagePending = ({
  area,
  children,
}: {
  /** The page's part of the settings area: which sections its navigation
   *  draws. Every page names it, so none draws the wrong navigation. */
  area: SettingsArea;
  children: ReactElement;
}): ReactElement => {
  const page = (
    <PendingNamesScope withheld={useNamesWithheld(area)}>
      {children}
    </PendingNamesScope>
  );
  return use(SettingsChromeContext) ? (
    page
  ) : (
    <SettingsShellPending area={area}>{page}</SettingsShellPending>
  );
};
