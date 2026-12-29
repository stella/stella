import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { InspectorRailTab } from "@stll/ui/inspector";

import { useRequireAccount } from "@/components/auth/use-require-account";
import type { GenericTab } from "@/components/inspector/inspector-store-types";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { RegisteredInspectorView } from "@/components/inspector/registered-inspector-view";
import {
  getPublicInspectorView,
  isPublicInspectorTab,
} from "@/components/inspector/view-registry";
import { PublicInspectorDock } from "@/components/public-inspector-rail";
import { PublicMemberDock } from "@/components/public-member-dock";
import { PublicTabRail } from "@/components/public-tab-rail";
import Tooltip from "@/components/tooltip";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";

/**
 * The inspector for the public law surface. A reader with a session gets the
 * workspace inspector, so a tab opened here behaves the way it does anywhere
 * else in the product; without one the dock renders the views the reader
 * opened and routes every account affordance to sign-in.
 *
 * The rail is always there, with or without a tab and on every law route: a
 * reader who has opened nothing yet can still see that a panel exists and
 * open it, which is what a matter's own inspector does. This is the only dock
 * on the surface; a reader seeds tabs into the store and never docks its own.
 */
type PublicLawInspectorProps = {
  /** Override for the body of the member's inspector. */
  sessionInspector?: ReactElement;
};

export const PublicLawInspector = ({
  sessionInspector,
}: PublicLawInspectorProps = {}) => {
  const user = useMaybeAuthenticatedUser();
  const tabs = useInspectorTabsStore((state) => state.tabs);

  if (user === null) {
    return <AnonymousViewDock tabs={tabs.filter(isPublicInspectorTab)} />;
  }

  return <PublicMemberDock sessionInspector={sessionInspector} user={user} />;
};

/**
 * What a reader without a session gets: the registry views themselves, on the
 * same geometry as the workspace inspector, and the same chat affordance on
 * the rail. The chat opens the account gate rather than a thread. Only kinds
 * registered for the public are drawn: a session that could not be read leaves
 * the member's own tabs in the store.
 */
const AnonymousViewDock = ({ tabs }: { tabs: readonly GenericTab[] }) => {
  const t = useTranslations();
  const activeId = useInspectorTabsStore((state) => state.activeId);
  const minimized = useInspectorTabsStore((state) => state.minimized);
  const setActive = useInspectorTabsStore((state) => state.setActive);
  const setMinimized = useInspectorTabsStore((state) => state.setMinimized);
  const closeTab = useInspectorTabsStore((state) => state.closeTab);
  const ensureAccount = useRequireAccount();

  // A tab may have been closed in a peer browser tab between renders, so the
  // active id is not assumed to name one of these.
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];
  const expanded = !minimized && active !== undefined;

  return (
    <PublicInspectorDock expanded={expanded}>
      <div className="bg-background flex h-full shadow-lg">
        <PublicTabRail
          chatAction={{
            label: t("inspector.openChat"),
            // The gate returns false for every visitor who reaches this dock,
            // which is the point: the chat is offered, and the account is
            // asked for here rather than by hiding the affordance.
            onActivate: () => {
              ensureAccount();
            },
            status: "enabled",
          }}
          minimized={minimized}
          onToggle={() => setMinimized(!minimized)}
        >
          <div className="flex flex-col">
            {tabs.map((tab) => (
              <RailTabButton
                active={tab.id === active?.id && !minimized}
                key={tab.id}
                onActivate={() => {
                  setActive(tab.id);
                  setMinimized(false);
                }}
                tab={tab}
              />
            ))}
          </div>
        </PublicTabRail>
        {expanded && (
          <RegisteredInspectorView
            onClose={() => closeTab(active.id)}
            onMoveToMain={() => closeTab(active.id, { movedToMain: true })}
            tab={active}
          />
        )}
      </div>
    </PublicInspectorDock>
  );
};

type RailTabButtonProps = {
  active: boolean;
  onActivate: () => void;
  tab: GenericTab;
};

const RailTabButton = ({ active, onActivate, tab }: RailTabButtonProps) => {
  const registration = getPublicInspectorView(tab.viewType);

  if (registration === undefined) {
    return null;
  }

  const RailIcon = registration.railIcon;

  return (
    <Tooltip
      content={tab.label}
      render={
        <InspectorRailTab
          active={active}
          aria-label={tab.label}
          onClick={onActivate}
        />
      }
    >
      <RailIcon active={active} tab={tab} />
    </Tooltip>
  );
};
