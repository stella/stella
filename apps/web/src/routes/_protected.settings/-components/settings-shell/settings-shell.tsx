import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { ChevronDownIcon, SearchIcon, XIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { sessionSignInsOptions } from "@/lib/account/session-sign-ins";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { pendingReviews } from "@/routes/_protected.settings/-account.security.logic";
import { landOnSetting } from "@/routes/_protected.settings/-components/settings-shell/setting-landing";
import { SETTINGS_ENTRY_ICONS } from "@/routes/_protected.settings/-components/settings-shell/settings-icons.logic";
import {
  settingAt,
  settingTitles,
} from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import type { SettingsAnswer } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { activeSettingsEntry } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { SettingsSearch } from "@/routes/_protected.settings/-components/settings-shell/settings-search";
import {
  SETTINGS_NAV_CLASS,
  SETTINGS_NAV_ITEM_CLASS,
  SETTINGS_NAV_SEARCH_CLASS,
  SETTINGS_NAV_SECTION_CLASS,
  SETTINGS_NAV_SECTION_LABEL_CLASS,
  SETTINGS_PHONE_MENU_CLASS,
  SettingsChromeScope,
  SettingsContent,
  SettingsNavPending,
  SettingsPhoneMenuPending,
  SettingsShellLayout,
} from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { SettingLandingScope } from "@/routes/_protected.settings/-components/settings-shell/use-page-filter";
import { useSettingsNav } from "@/routes/_protected.settings/-components/settings-shell/use-settings-nav";

type SettingsShellProps = {
  children: ReactNode;
};

/**
 * The settings area inside the app frame: account and organization pages
 * share this navigation, so moving between them never changes the frame.
 * Its regions come from `SettingsShellLayout`, which a settings page's
 * pending view draws on a cold load before this shell mounts.
 */
export const SettingsShell = ({ children }: SettingsShellProps) => {
  const t = useTranslations();
  const { hash, pathname, visit } = useRouterState({
    select: ({ location }) => ({
      hash: location.hash,
      pathname: location.pathname,
      visit: location.state.__TSR_key ?? "",
    }),
    structuralSharing: true,
  });
  const setting = settingAt({ hash, pathname });
  // Choosing the setting the address already points at navigates nowhere.
  const [repeats, setRepeats] = useState(0);
  const reviewCount = usePendingSignInReviewCount();
  const [query, setQuery] = useState("");
  const [phoneSearch, setPhoneSearch] = useState<"closed" | "open">("closed");
  const { groups, phase, roleView } = useSettingsNav({
    readSharepoint: false,
  });
  const active = activeSettingsEntry(groups, pathname);
  const landing =
    setting === undefined ? undefined : `${visit} ${repeats} ${setting}`;
  const endSearch = () => {
    setQuery("");
    setPhoneSearch("closed");
  };
  const openAnswer = (opens: SettingsAnswer["opens"]) => {
    endSearch();
    if (
      opens.type === "setting" &&
      opens.to === pathname &&
      opens.setting === setting
    ) {
      setRepeats((count) => count + 1);
    }
  };

  const menu = (
    <div className={SETTINGS_PHONE_MENU_CLASS}>
      {phase === "reading" ? (
        <SettingsPhoneMenuPending />
      ) : (
        <Menu>
          <MenuTrigger
            aria-label={t("common.settings")}
            render={
              <Button
                className="min-w-0 flex-1 justify-between"
                variant="outline"
              />
            }
          >
            <TruncatedText>
              {t(
                active === undefined ? "common.settings" : active.pageLabelKey,
              )}
            </TruncatedText>
            <ChevronDownIcon className="size-4 shrink-0" />
          </MenuTrigger>
          <MenuPopup align="start">
            {groups.map((group) => (
              <MenuGroup key={group.id}>
                <MenuGroupLabel>{t(group.labelKey)}</MenuGroupLabel>
                {group.entries.map((entry) => {
                  const Icon = SETTINGS_ENTRY_ICONS[entry.id];
                  return (
                    <MenuItem
                      key={entry.id}
                      render={
                        <Link
                          aria-current={
                            entry === active?.entry ? "true" : undefined
                          }
                          to={entry.to}
                        />
                      }
                    >
                      <Icon className="size-4" />
                      {t(entry.labelKey)}
                      {entry.id === SECURITY_PATH && reviewCount > 0 && (
                        <SignInReviewBadge count={reviewCount} />
                      )}
                    </MenuItem>
                  );
                })}
              </MenuGroup>
            ))}
          </MenuPopup>
        </Menu>
      )}
      <Button
        aria-label={t("settings.menu.search")}
        onClick={() => setPhoneSearch("open")}
        size="icon"
        variant="outline"
      >
        <SearchIcon />
      </Button>
    </div>
  );

  const nav =
    phase === "reading" ? (
      <SettingsNavPending
        area={
          pathname.startsWith("/settings/organization")
            ? "organization"
            : "account"
        }
      />
    ) : (
      <nav aria-label={t("common.settings")} className={SETTINGS_NAV_CLASS}>
        {groups.map((group) => (
          <div key={group.id} className={SETTINGS_NAV_SECTION_CLASS}>
            <div className={SETTINGS_NAV_SECTION_LABEL_CLASS}>
              {t(group.labelKey)}
            </div>
            {group.entries.map((entry) => {
              const Icon = SETTINGS_ENTRY_ICONS[entry.id];
              const current = entry === active?.entry;
              return (
                <Link
                  key={entry.id}
                  // The router marks the open page itself; a page behind the
                  // entry marks its entry here.
                  aria-current={current ? "true" : undefined}
                  className={cn(
                    SETTINGS_NAV_ITEM_CLASS,
                    current &&
                      "bg-sidebar-accent text-sidebar-accent-foreground",
                  )}
                  to={entry.to}
                >
                  <Icon className="size-4" />
                  <span>{t(entry.labelKey)}</span>
                  {entry.id === SECURITY_PATH && reviewCount > 0 && (
                    <SignInReviewBadge count={reviewCount} />
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </nav>
    );

  return (
    <SettingsShellLayout
      mobileMenu={
        phoneSearch === "closed" ? (
          menu
        ) : (
          <SettingsSearch
            autoFocus
            groups={groups}
            onOpened={openAnswer}
            onQueryChange={setQuery}
            query={query}
          >
            {({ answers, field }) => (
              <div className="flex flex-col gap-3">
                <div className={SETTINGS_PHONE_MENU_CLASS}>
                  <div className="min-w-0 flex-1">{field}</div>
                  <Button
                    aria-label={t("common.close")}
                    onClick={endSearch}
                    size="icon"
                    variant="ghost"
                  >
                    <XIcon />
                  </Button>
                </div>
                {answers !== null && (
                  <ScrollArea className="max-h-[50dvh]">{answers}</ScrollArea>
                )}
              </div>
            )}
          </SettingsSearch>
        )
      }
      nav={
        <SettingsSearch
          groups={groups}
          onOpened={openAnswer}
          onQueryChange={setQuery}
          query={query}
        >
          {({ answers, field }) => (
            <div className="flex h-full flex-col">
              <div className={SETTINGS_NAV_SEARCH_CLASS}>{field}</div>
              <ScrollArea className="min-h-0 flex-1">
                {answers === null ? nav : <div className="p-3">{answers}</div>}
              </ScrollArea>
            </div>
          )}
        </SettingsSearch>
      }
    >
      <ScrollArea className="min-h-0 min-w-0 flex-1">
        <SettingsContent>
          {/* The role arrives with the app's shell; only a failed read
              speaks here, never a loading line above the page. */}
          {roleView.type !== "pending" && <QueryViewFeedback view={roleView} />}
          {setting !== undefined && (
            <SettingLanding
              key={landing}
              titles={settingTitles({ pathname, setting }).map((key) => t(key))}
            />
          )}
          <SettingLandingScope value={landing}>
            <SettingsChromeScope>{children}</SettingsChromeScope>
          </SettingLandingScope>
        </SettingsContent>
      </ScrollArea>
    </SettingsShellLayout>
  );
};

/** Lands on the setting the address points at. */
const SettingLanding = ({ titles }: { titles: readonly string[] }) => {
  const ref = useRef<HTMLSpanElement>(null);
  useMountEffect(() => {
    const content = ref.current?.parentElement;
    return content ? landOnSetting({ content, titles }) : undefined;
  });
  return <span hidden ref={ref} />;
};

const SECURITY_PATH = "/settings/account/security";

/** How many sign-ins wait for the account holder's review. */
const usePendingSignInReviewCount = (): number => {
  const { id } = useAuthenticatedUser();
  // A failed read shows no badge; the security page offers the retry.
  const signIns = queryView(useQuery(sessionSignInsOptions(id)), {
    isEmpty: () => false,
  });
  useQueryViewError(signIns, "SettingsShell:signInReviews");
  return signIns.type === "items" ? pendingReviews(signIns.items).length : 0;
};

const SignInReviewBadge = ({ count }: { count: number }) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <Badge
      aria-label={t("settings.account.security.navReviewCount", { count })}
      className="ms-auto"
      tone="warning"
    >
      <span className="tabular-nums">{format.number(count)}</span>
    </Badge>
  );
};
