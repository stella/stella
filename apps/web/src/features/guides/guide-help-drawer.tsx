import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  ENTITIES_PER_WORKSPACE_MAX,
  PROPERTIES_PER_WORKSPACE_MAX,
} from "@stll/api-contract";
import { publicSiteUrl } from "@stll/api-contract/public-site";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { DiscordLogoIcon, GitHubLogoIcon } from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { BookTextIcon, KeyboardIcon, MailIcon } from "@stll/ui/icons";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { isGuideTourAvailable } from "@/features/guides/guide-availability";
import {
  GuideChecklist,
  GuideChecklistSkeleton,
} from "@/features/guides/guide-checklist";
import { hasGuideWorkspaceView } from "@/features/guides/guide-route";
import { GUIDE_TOURS } from "@/features/guides/guide-tours";
import {
  GUIDE_TOUR_STATUSES,
  type GuideTour,
} from "@/features/guides/guide-types";
import { useGuideRunner } from "@/features/guides/use-guide-runner";
import { useOnboardingProgress } from "@/features/guides/use-onboarding-progress";
import { usePermissions } from "@/hooks/use-permissions";
import { pageStays } from "@/lib/account/page-stays";
import { roleOptions } from "@/lib/auth-queries";
import { COMMUNITY_FORUM_URL, GITHUB_FEEDBACK_URL } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { useKeyboardShortcutsDialogStore } from "@/lib/keyboard-shortcuts-dialog-store";
import { CONTACT_EMAIL } from "@/lib/platform/contact";
import { entitySummariesCountOptions } from "@/lib/workspaces/queries/entities";
import { propertiesOptions } from "@/lib/workspaces/queries/properties";
import { viewsOptions } from "@/lib/workspaces/queries/views";

const SUPPORT_CHANNEL_NAMES = {
  discord: "Discord",
  github: "GitHub",
} as const;

// The sidebar's matter list decides which matter the matter tours run in.
// Until it has loaded the checklist cannot be final; when it has failed the
// matter tours are missing for a reason the user must be able to retry.
export type GuideWorkspaceListState =
  | { status: "pending" }
  | { status: "ready" }
  | { status: "failed"; isRetrying: boolean; retry: () => void };

type GuideHelpDrawerProps = {
  finalFocus?: () => HTMLElement | null | false;
  popupRef?: (node: HTMLDivElement | null) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  workspaceList: GuideWorkspaceListState;
  workspaceId: string | undefined;
};

export const GuideHelpDrawer = ({
  finalFocus,
  popupRef,
  onOpenChange,
  open,
  workspaceList,
  workspaceId,
}: GuideHelpDrawerProps) => {
  const t = useTranslations();
  // `usePermissions` fails closed while the role loads; without this the
  // drawer would briefly render a checklist missing every permission-gated
  // tour instead of the skeleton.
  const { isPending: rolePending } = useQuery(roleOptions);
  const canUseChat = usePermissions({ chat: ["create"] });
  const canCreateDocument = usePermissions({ entity: ["create"] });
  const canCreateProperty = usePermissions({ property: ["create"] });
  const canCreatePlaybook = usePermissions({ playbook: ["create"] });
  const availabilityWorkspaceId = workspaceId ?? "";
  const matterToursPermitted = canCreateDocument || canCreateProperty;
  const entitiesCountQuery = useQuery({
    ...entitySummariesCountOptions(availabilityWorkspaceId),
    enabled: open && workspaceId !== undefined && canCreateDocument,
  });
  const propertiesCountQuery = useQuery({
    ...propertiesOptions(availabilityWorkspaceId),
    enabled: open && workspaceId !== undefined && canCreateProperty,
    select: (properties) => properties.length,
  });
  const viewsQuery = useQuery({
    ...viewsOptions(availabilityWorkspaceId),
    enabled: open && workspaceId !== undefined && matterToursPermitted,
  });
  const entitiesCount = entitiesCountQuery.data;
  const propertiesCount = propertiesCountQuery.data;
  const viewsAvailable =
    viewsQuery.data !== undefined && hasGuideWorkspaceView(viewsQuery.data);
  const availabilityQueries = [
    entitiesCountQuery,
    propertiesCountQuery,
    viewsQuery,
  ].filter((query) => query.isEnabled);
  const availabilityPending =
    open &&
    (rolePending ||
      workspaceList.status === "pending" ||
      availabilityQueries.some((query) => query.isPending));
  const failedAvailabilityQueries = availabilityQueries.filter(
    (query) => query.isError,
  );
  const workspaceListFailed = workspaceList.status === "failed";
  const availabilityFailed =
    workspaceListFailed || failedAvailabilityQueries.length > 0;
  const availabilityRetrying =
    (workspaceList.status === "failed" && workspaceList.isRetrying) ||
    failedAvailabilityQueries.some((query) => query.isFetching);
  const tours = GUIDE_TOURS.filter((tour) =>
    isGuideTourAvailable(tour.id, {
      canUseChat,
      canCreateDocument,
      canCreateProperty,
      documentsAvailable:
        entitiesCount !== undefined &&
        viewsAvailable &&
        entitiesCount < ENTITIES_PER_WORKSPACE_MAX,
      tabularReviewAvailable:
        propertiesCount !== undefined &&
        viewsAvailable &&
        propertiesCount < PROPERTIES_PER_WORKSPACE_MAX,
      canCreatePlaybook,
    }),
  );
  const expectedTours = GUIDE_TOURS.filter((tour) =>
    isGuideTourAvailable(tour.id, {
      canUseChat,
      canCreateDocument,
      canCreateProperty,
      documentsAvailable:
        canCreateDocument &&
        (viewsQuery.data === undefined || viewsAvailable) &&
        (entitiesCount === undefined ||
          entitiesCount < ENTITIES_PER_WORKSPACE_MAX),
      tabularReviewAvailable:
        canCreateProperty &&
        (viewsQuery.data === undefined || viewsAvailable) &&
        (propertiesCount === undefined ||
          propertiesCount < PROPERTIES_PER_WORKSPACE_MAX),
      canCreatePlaybook,
    }),
  );
  const progress = useOnboardingProgress(tours);
  const runner = useGuideRunner({
    onCompleted: (tourId) =>
      progress.setTourStatus(tourId, GUIDE_TOUR_STATUSES.completed),
    workspaceId,
  });

  const handleStart = (tour: GuideTour) => {
    onOpenChange(false);
    runner.runTour(tour);
  };

  return (
    <Sheet onOpenChange={onOpenChange} open={open}>
      <SheetPopup
        finalFocus={finalFocus}
        ref={popupRef}
        side="inline-start"
        closeLabel={t("common.close")}
      >
        <SheetHeader>
          <SheetTitle>{t("guides.help.title")}</SheetTitle>
        </SheetHeader>
        <SheetPanel>
          {availabilityFailed && (
            <RecoverableErrorStatus
              className="mb-3 flex flex-col items-start gap-1"
              message={t("errors.actionFailed")}
              messageClassName="text-muted-foreground text-sm"
              actions={
                <Button
                  disabled={availabilityRetrying}
                  disabledReason={t("common.retrying")}
                  onClick={() => {
                    if (workspaceList.status === "failed") {
                      workspaceList.retry();
                    }
                    detached(
                      Promise.all(
                        failedAvailabilityQueries.map(async (query) =>
                          query.refetch(),
                        ),
                      ),
                      "guides.availability-retry",
                    );
                  }}
                  size="sm"
                  variant="ghost"
                >
                  {t("common.retry")}
                </Button>
              }
            />
          )}
          {availabilityPending ? (
            <GuideChecklistSkeleton tourCount={expectedTours.length} />
          ) : (
            <GuideChecklist
              activeTourId={runner.activeTourId}
              onStart={handleStart}
              progress={progress}
              tours={tours}
            />
          )}
        </SheetPanel>
        <GuideSupportFooter onLeave={() => onOpenChange(false)} />
      </SheetPopup>
    </Sheet>
  );
};

type GuideSupportFooterProps = {
  /** Closes the drawer, before another dialog takes its place. */
  onLeave: () => void;
};

export const GuideSupportFooter = (props: GuideSupportFooterProps) => (
  <SheetFooter>
    <GuideSupportLinks {...props} />
  </SheetFooter>
);

const GuideSupportLinks = ({ onLeave }: GuideSupportFooterProps) => {
  const t = useTranslations();
  const openShortcuts = useKeyboardShortcutsDialogStore((state) => state.open);

  return (
    <nav className="flex grow flex-col gap-2">
      <div className="grid grid-cols-3 gap-2">
        <Button
          className="min-w-0 justify-self-start"
          render={
            <a
              // The label duplicates the visible text: the anchor's children
              // are injected by `Button`, so the linter cannot see them.
              aria-label={SUPPORT_CHANNEL_NAMES.discord}
              href={sanitizeHref(COMMUNITY_FORUM_URL)}
              rel="noreferrer noopener"
              target="_blank"
            />
          }
          size="sm"
          variant="secondary"
        >
          <DiscordLogoIcon />
          <bdi>{SUPPORT_CHANNEL_NAMES.discord}</bdi>
        </Button>
        <Button
          className="min-w-0 justify-self-start"
          render={
            <a
              aria-label={SUPPORT_CHANNEL_NAMES.github}
              href={sanitizeHref(GITHUB_FEEDBACK_URL)}
              rel="noreferrer noopener"
              target="_blank"
            />
          }
          size="sm"
          variant="secondary"
        >
          <GitHubLogoIcon />
          <bdi>{SUPPORT_CHANNEL_NAMES.github}</bdi>
        </Button>
        <Button
          className="min-w-0 justify-self-start"
          render={
            <a
              aria-label={t("common.documentation")}
              href={sanitizeHref(publicSiteUrl("docs"))}
              rel="noreferrer noopener"
              target="_blank"
            />
          }
          size="sm"
          variant="secondary"
        >
          <BookTextIcon />
          {t("common.documentation")}
        </Button>
      </div>
      <div className="border-border flex flex-col items-center gap-2 border-t pt-2">
        <Button
          onClick={() => {
            onLeave();
            openShortcuts();
          }}
          size="sm"
          variant="secondary"
        >
          <KeyboardIcon />
          {t("navigation.shortcutsDialog.title")}
        </Button>
        <Button
          render={
            <a
              aria-label={t("guides.community.personalSupport")}
              href={`mailto:${CONTACT_EMAIL}`}
              onClick={() => pageStays("other-app")}
            />
          }
          size="sm"
          variant="secondary"
        >
          <MailIcon />
          {t("guides.community.personalSupport")}
        </Button>
      </div>
    </nav>
  );
};
