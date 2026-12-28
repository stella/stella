import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { useStore } from "zustand";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { BidiText } from "@stll/ui/bidi-text";
import {
  BuildingIcon,
  ChevronsUpDownIcon,
  CogIcon,
  GlobeIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SunIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { OrganizationSignInNotice } from "@/components/auth/organization-sign-in-notice";
import { CreateOrganizationDialog } from "@/components/create-organization-dialog";
import { DevSidebarGroup } from "@/components/dev-sidebar-group";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  sidebarIdentityTriggerClassName,
  SidebarMenuItem,
  useSidebarLayout,
} from "@/components/sidebar";
import { THEMES, useTheme } from "@/components/theme-provider";
import Tooltip from "@/components/tooltip";
import { UserIdentity, UserIdentityAvatar } from "@/components/user-avatar";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { useSignOut } from "@/hooks/use-sign-out";
import { setLang } from "@/i18n/client-document-locale";
import {
  LANG_ENDONYMS,
  selectLang,
  supportedLanguages,
  useI18nStore,
} from "@/i18n/i18n-store";
import { MEMBER_HOME, openOrganization } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import type { Role } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { readQueryResult } from "@/lib/errors/query-result";
import { openAnotherSignIn } from "@/lib/errors/session-expired";
import { notifyUserError } from "@/lib/errors/user-toast";
import { getDisplayName } from "@/lib/get-display-name";
import { roleTranslationKeys } from "@/lib/organization/consts";
import {
  getOrganizationCreationOwner,
  organizationCreationView,
} from "@/lib/organization/creation-state";
import { organizationListOptions } from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";

const isDev = import.meta.env.DEV;

type SidebarUserMenuProps = {
  user: {
    activeOrganizationId: string;
    email: string;
    id: string;
    image: string | null | undefined;
    name: string | undefined;
  };
};

/** Sidebar footer block with the user avatar and account menu. Shared
 * between the workspace sidebar and the public law shell so the chrome
 * stays identical on both surfaces. */
export const SidebarUserMenu = ({ user }: SidebarUserMenuProps) => {
  const t = useTranslations();
  // The popup unmounts while the member decides what to do with open work.
  const analytics = useAnalytics();
  const { isPending: isSwitchPending, mutate: switchOrganization } =
    useMutation({
      mutationFn: async (organizationId: string) =>
        await settleBeforeSessionChange(async (left) =>
          readQueryResult(
            await openOrganization({
              left,
              organizationId,
              href: () => MEMBER_HOME,
            }),
          ),
        ),
      onError: (error) => {
        notifyUserError(error, t("errors.actionFailed"));
        analytics.captureError(error, {
          fingerprintKey: "OrganizationMenuSection:failure",
          scope: {
            type: "handler",
            handlerId: "OrganizationMenuSection:failure",
          },
        });
      },
    });

  const [createOpen, setCreateOpen] = useState(false);
  const queryClient = useQueryClient();
  const creationOwner = getOrganizationCreationOwner(
    queryClient,
    toSafeId(user.id),
  );
  const creationState = useStore(creationOwner.state);
  const createdOrganization =
    organizationCreationView(creationState).organization;
  const navigate = useNavigate();
  const signOut = useSignOut();
  const sidebarLayout = useSidebarLayout();
  const isCollapsed = sidebarLayout === "rail";
  const { theme, setTheme } = useTheme();
  const lang = useI18nStore(selectLang);
  const roleQuery = useChromeQuery(roleOptions);
  const roleView = queryView(roleQuery);
  useQueryViewError(roleView, "SidebarUserMenu:query");
  const role = roleView.type === "items" ? roleView.items : undefined;

  const displayName = getDisplayName(user.name, user.email) ?? t("common.user");

  return (
    <SidebarMenuItem>
      <Menu>
        <Tooltip
          content={isCollapsed ? displayName : null}
          render={
            <MenuTrigger
              className={cn(
                sidebarIdentityTriggerClassName(sidebarLayout),
                "data-popup-open:bg-sidebar-accent",
              )}
            />
          }
          side="right"
        >
          <UserIdentityAvatar
            className="size-7 rounded-full"
            fallbackClassName="text-3xs"
            image={user.image}
            name={displayName}
          />
          {!isCollapsed && (
            <>
              <div className="flex min-w-0 flex-col justify-center">
                {user.name ? (
                  <>
                    <div className="flex min-w-0 items-center gap-1.5">
                      <TruncatedText
                        className="text-sm font-medium"
                        render={<BidiText as="span" />}
                      >
                        {user.name}
                      </TruncatedText>
                      {role && (
                        <span className="bg-muted text-muted-foreground text-3xs inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-medium select-none">
                          {t(roleTranslationKeys[role].labelKey)}
                        </span>
                      )}
                    </div>
                    {user.email && (
                      <TruncatedText
                        className="text-muted-foreground text-xs"
                        render={<BidiText as="span" direction="ltr" />}
                      >
                        {user.email}
                      </TruncatedText>
                    )}
                  </>
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <TruncatedText
                      className="text-sm font-medium"
                      render={
                        <BidiText
                          as="span"
                          direction={user.email ? "ltr" : "auto"}
                        />
                      }
                    >
                      {user.email || t("common.user")}
                    </TruncatedText>
                    {role && (
                      <span className="bg-muted text-muted-foreground text-3xs inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-medium select-none">
                        {t(roleTranslationKeys[role].labelKey)}
                      </span>
                    )}
                  </div>
                )}
              </div>
              <ChevronsUpDownIcon className="ms-auto size-4 opacity-50" />
            </>
          )}
        </Tooltip>
        <MenuPopup align="end" className="w-56" side="top" sideOffset={8}>
          <OrganizationMenuSection
            isSwitchPending={isSwitchPending}
            switchOrganization={switchOrganization}
            onCreate={() => setCreateOpen(true)}
            activeOrganizationId={user.activeOrganizationId}
            role={role}
            userId={user.id}
          />
          {createdOrganization !== null && (
            <MenuItem onClick={() => setCreateOpen(true)}>
              <BuildingIcon />
              {t("organization.switchOrganization")}
              <BidiText as="span">{createdOrganization.name}</BidiText>
            </MenuItem>
          )}
          <MenuItem
            onClick={() => {
              detached(
                navigate({
                  to: "/settings",
                }),
                "sidebar-user-menu.navigate",
              );
            }}
          >
            <CogIcon />
            {t("common.settings")}
          </MenuItem>
          <MenuSeparator />
          <MenuSub>
            <MenuSubTrigger>
              <SunIcon />
              {t("appearance.title")}
            </MenuSubTrigger>
            <MenuSubPopup>
              <MenuGroup>
                <MenuGroupLabel>{t("appearance.theme")}</MenuGroupLabel>
                <MenuRadioGroup value={theme}>
                  {THEMES.map((themeOption) => (
                    <MenuRadioItem
                      key={themeOption}
                      onClick={() => setTheme(themeOption)}
                      value={themeOption}
                    >
                      <div className="flex items-center gap-1.5">
                        {
                          {
                            light: <SunIcon />,
                            dark: <MoonIcon />,
                            system: <MonitorIcon />,
                          }[themeOption]
                        }
                        {t(`appearance.${themeOption}`)}
                      </div>
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuGroup>
            </MenuSubPopup>
          </MenuSub>
          <MenuSub>
            <MenuSubTrigger>
              <GlobeIcon />
              {t("common.language")}
            </MenuSubTrigger>
            <MenuSubPopup>
              <MenuRadioGroup value={lang}>
                {supportedLanguages.map((langCode) => (
                  <MenuRadioItem
                    key={langCode}
                    onClick={() =>
                      detached(
                        setLang(queryClient, langCode),
                        "sidebar-user-menu.set-lang",
                      )
                    }
                    value={langCode}
                  >
                    {LANG_ENDONYMS[langCode]}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuSubPopup>
          </MenuSub>
          {isDev && <DevSidebarGroup />}
          <MenuSeparator />
          <MenuItem
            disabled={signOut.isPending}
            onClick={() => signOut.mutate()}
          >
            <LogOutIcon />
            {t("common.signOut")}
          </MenuItem>
          <MenuItem
            aria-label={t("selfhost.viewReleaseNotes")}
            className="text-foreground-ghost data-highlighted:text-foreground text-2xs min-h-0 px-2 pt-1.5 pb-1 tabular-nums"
            label={t("selfhost.viewReleaseNotes")}
            nativeButton={false}
            render={
              <a
                aria-label={t("selfhost.viewReleaseNotes")}
                href={sanitizeHref(publicSiteUrl("changelog"))}
                rel="noreferrer"
                target="_blank"
              />
            }
          >
            v{__APP_VERSION__} · {__APP_COMMIT_SHA__.slice(0, 12)}
          </MenuItem>
        </MenuPopup>
      </Menu>
      {createOpen && (
        <CreateOrganizationDialog
          open
          onOpenChange={setCreateOpen}
          userId={user.id}
        />
      )}
    </SidebarMenuItem>
  );
};

type OrganizationMenuSectionProps = {
  isSwitchPending: boolean;
  switchOrganization: (id: string) => void;
  onCreate: () => void;
  activeOrganizationId: string;
  role: Role | undefined;
  userId: string;
};

/** Organization block at the top of the user menu: every organization the user
 * belongs to in one list, the active one checked, then the create action. One
 * shape for one organization or many, so the list never reads as a header.
 *
 * Owns the organization list query rather than taking it as a prop so the
 * sidebar reads the active organization and the switchable ones from one cache
 * entry, and therefore one `organization/list` request per route. */
const OrganizationMenuSection = ({
  isSwitchPending,
  switchOrganization,
  onCreate,
  activeOrganizationId,
  role,
  userId,
}: OrganizationMenuSectionProps) => {
  const t = useTranslations();
  const organizationsQuery = useChromeQuery(organizationListOptions(userId));
  const organizationsView = queryView(organizationsQuery);
  useQueryViewError(organizationsView, "OrganizationMenuSection:query");
  const organizations =
    organizationsView.type === "items" ? organizationsView.items : undefined;

  const activeOrganization = organizations?.find(
    (organization) => organization.id === activeOrganizationId,
  );

  if (!(organizations && activeOrganization)) {
    return null;
  }

  return (
    <>
      <QueryViewFeedback view={organizationsView} />
      <MenuGroup>
        <MenuGroupLabel>{t("common.organizations")}</MenuGroupLabel>
        <MenuRadioGroup value={activeOrganizationId}>
          {organizations.map((organization) => (
            <MenuRadioItem
              closeOnClick
              key={organization.id}
              disabled={isSwitchPending}
              onClick={() => {
                if (organization.id !== activeOrganizationId) {
                  switchOrganization(organization.id);
                }
              }}
              value={organization.id}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <UserIdentity
                  as="span"
                  avatarClassName="size-5"
                  className="min-w-0"
                  image={organization.logo}
                  name={organization.name}
                  nameClassName="text-base font-normal sm:text-sm"
                />
                {organization.id === activeOrganization.id && (
                  <OrganizationRoleBadge role={role} />
                )}
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        {activeOrganization.signIn === "company" && (
          <>
            <OrganizationSignInNotice
              purpose="open"
              organization={activeOrganization.name}
            />
            <MenuItem
              onClick={() =>
                openAnotherSignIn(
                  window.location.pathname +
                    window.location.search +
                    window.location.hash,
                )
              }
            >
              {t("auth.sso.signInAnotherWay")}
            </MenuItem>
          </>
        )}
      </MenuGroup>
      <MenuItem onClick={onCreate}>
        <PlusIcon />
        {t("organization.newOrganization")}
      </MenuItem>
      <MenuSeparator />
    </>
  );
};

/** The signed-in user's role in the active organization. */
const OrganizationRoleBadge = ({ role }: { role: Role | undefined }) => {
  const t = useTranslations();

  if (!role) {
    return null;
  }

  return (
    <span className="bg-muted text-muted-foreground text-2xs inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 font-medium select-none">
      {t(roleTranslationKeys[role].labelKey)}
    </span>
  );
};
