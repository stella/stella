import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  ActivityIcon,
  BellIcon,
  ClipboardIcon,
  CpuIcon,
  DictateIcon,
  InfoIcon,
  SecurityIcon,
  SignatureIcon,
  SlidersHorizontalIcon,
} from "@stll/ui/icons";
import type { LucideIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DesktopSidebarFooter } from "../shared/DesktopSidebarFooter";
import type { SidebarAccount } from "../shared/DesktopSidebarFooter";
import { accountDisplay, accountStatusTone } from "./account-presentation";
import type { DesktopAccountState } from "./account-presentation";
import { SETTINGS_PAGES_AFTER_DIVIDER } from "./settings-pages";
import type { SettingsPage } from "./settings-pages";

/**
 * The Settings window's navigation: one entry per page, then who this
 * computer is linked as and the appearance at the bottom. The pages scroll
 * when the window is too short to hold them all.
 */
export const SettingsSidebar = ({
  accountState,
  current,
  onSelect,
  pages,
  topInset,
}: {
  accountState: DesktopAccountState;
  current: SettingsPage;
  onSelect: (page: SettingsPage) => void;
  /** The pages this account and computer offer, in sidebar order. */
  pages: readonly SettingsPage[];
  /** Room for the macOS window buttons drawn over the page. */
  topInset: "titleBar" | "none";
}) => {
  const t = useTranslations("settings");
  const sidebarAccount = useSettingsAccount(accountState);
  const before = pages.filter((page) => !isAfterDivider(page));
  const after = pages.filter(isAfterDivider);

  return (
    <aside
      className={cn(
        "bg-sidebar text-sidebar-foreground border-sidebar-border flex w-51 shrink-0 flex-col gap-3 overflow-hidden border-e px-4 pb-4",
        // The pages start below the title bar; the account closes the sidebar.
        topInset === "titleBar" ? "pt-11" : "pt-6",
      )}
    >
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <nav aria-label={t("title")} className="flex flex-col gap-2">
          <SidebarPages current={current} onSelect={onSelect} pages={before} />
          {after.length > 0 ? (
            <>
              <div
                aria-hidden="true"
                className="bg-sidebar-border mx-1.5 h-px"
              />
              <SidebarPages
                current={current}
                onSelect={onSelect}
                pages={after}
              />
            </>
          ) : null}
        </nav>
      </ScrollArea>
      <DesktopSidebarFooter
        account={sidebarAccount}
        onOpenAccount={() => {
          onSelect("general");
        }}
      />
    </aside>
  );
};

const isAfterDivider = (page: SettingsPage) =>
  SETTINGS_PAGES_AFTER_DIVIDER.some((after) => after === page);

const PAGE_ICONS = {
  about: InfoIcon,
  activity: ActivityIcon,
  agents: CpuIcon,
  clipboard: ClipboardIcon,
  dictation: DictateIcon,
  general: SlidersHorizontalIcon,
  notifications: BellIcon,
  permissions: SecurityIcon,
  signing: SignatureIcon,
} as const satisfies Record<SettingsPage, LucideIcon>;

const SidebarPages = ({
  current,
  onSelect,
  pages,
}: {
  current: SettingsPage;
  onSelect: (page: SettingsPage) => void;
  pages: readonly SettingsPage[];
}) => {
  const t = useTranslations("settings.pages");
  return (
    <ul className="flex flex-col gap-0.5">
      {pages.map((page) => {
        const Icon = PAGE_ICONS[page];
        const isCurrent = page === current;
        return (
          <li key={page}>
            <Button
              aria-current={isCurrent ? "page" : undefined}
              className="w-full justify-start gap-2.5 px-2 font-normal data-pressed:font-medium"
              data-page={page}
              onClick={() => {
                onSelect(page);
              }}
              selected={isCurrent}
              variant="ghost"
            >
              <Icon
                aria-hidden="true"
                className={isCurrent ? "opacity-100" : "opacity-70"}
              />
              <TruncatedText hint={false}>{t(page)}</TruncatedText>
            </Button>
          </li>
        );
      })}
    </ul>
  );
};

/** The Settings window's account as the sidebar footer shows it. */
const useSettingsAccount = (state: DesktopAccountState): SidebarAccount => {
  const t = useTranslations("settings");
  const display = accountDisplay(state);
  const tone = accountStatusTone(display.presentation.status);
  return {
    avatar: display.avatar,
    name: display.name,
    status:
      tone === null ? null : { label: t(display.presentation.statusKey), tone },
  };
};
