import { panic } from "better-result";
import type { Result } from "better-result";
import { Link, useRouter } from "expo-router";
import { useFormatter, useTranslations } from "use-intl";

import {
  ListItem,
  ListItemContent,
  ListLead,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";

import { MATTER_LEAD_TILE_SIZE, MatterTile } from "@/components/matter-tile";
import { useCan } from "@/components/role";
import { useLayout, useSelection } from "@/components/selection";
import { SwipeRow } from "@/components/swipe-row";
import type { SwipeAction } from "@/components/swipe-row";
import { useOptimisticWrite } from "@/components/use-optimistic-write";
import { usePickDocument } from "@/components/use-pick-document";
import { useScan } from "@/components/use-scan";
import { WriteFailureNotice } from "@/components/write-failure";
import type { AccessTokenSource } from "@/connection/session";
import { PauseIcon, PlayIcon } from "@/icons.gen";
import { canScan } from "@/native/document-scanner";
import type { ApiError } from "@/state/api-request";
import type { MatterSummary } from "@/state/matters";
import { matterTimerAction, startTimer, toggleTimer } from "@/state/timers";
import type { MatterTimerAction, Timer } from "@/state/timers";

/**
 * One matter: its name, its number under it and, at its end, the day of its
 * last activity, or that its timer runs. The day is a date, not "2 days ago":
 * Hermes, the app's JavaScript engine, cannot format relative times. Without
 * its client's heading above, the row names the client instead of the number.
 * Tapping it opens the matter, beside the
 * list where the window has two columns, which marks it as the one open.
 * Swiping it starts a timer on it, or pauses or resumes the one it has.
 * Holding it adds to it without opening it: a task, or a scanned document
 * where the device can scan.
 */
export const MatterRow = ({
  matter,
  place,
  source,
  timers,
  underClient = false,
}: {
  matter: MatterSummary;
  /** Its place in its list, or `lead` as the one matter the screen opens with. */
  place: ListPlace | "lead";
  source: AccessTokenSource;
  /** Every timer as the last load read them; null when they could not be read. */
  timers: readonly Timer[] | null;
  underClient?: boolean;
}) => {
  const format = useFormatter();
  const t = useTranslations("matter");
  const timerText = useTranslations("timers");
  const timer = timers === null ? null : matterTimerAction(timers, matter.id);
  const reportedRunning = timer?.type === "pause";
  const {
    failure,
    saving,
    value: running,
    write,
  } = useOptimisticWrite({
    from: timers ?? matter,
    kind: "timers",
    reported: reportedRunning,
    source,
  });
  const router = useRouter();
  const scan = useScan(matter.id);
  const pick = usePickDocument(matter.id);
  const layout = useLayout();
  const selection = useSelection();
  const canAdd = useCan({ entity: ["create"] });
  const open =
    layout.usesSplitView && selection.matter?.workspaceId === matter.id;
  const activity =
    matter.lastActivityAt === null || matter.lastActivityAt === undefined
      ? undefined
      : format.dateTime(new Date(matter.lastActivityAt), {
          day: "numeric",
          month: "short",
        });
  const saveFailure = (
    <WriteFailureNotice
      failure={failure}
      message={timerText(
        timer?.type === "start" ? "startFailed" : "changeFailed",
      )}
    />
  );

  // Until the timers load again after a change, the timer to pause or
  // resume is not known, so the row offers nothing to swipe.
  const swipe =
    timer === null || saving || running !== reportedRunning
      ? null
      : timerSwipe({
          labels: {
            pause: t("pauseTimer"),
            resume: t("resumeTimer"),
            start: t("startTimer"),
          },
          matterId: matter.id,
          source,
          timer,
          write,
        });

  const row = (
    <SwipeRow actions={{ leading: swipe, trailing: null }}>
      {(accessibility) => (
        <Link
          asChild
          href={{
            pathname: "/matter/[workspaceId]",
            params: { workspaceId: matter.id, name: matter.name },
          }}
          onPress={(event) => {
            if (layout.usesSplitView) {
              event.preventDefault();
              selection.select("matter", {
                name: matter.name,
                workspaceId: matter.id,
              });
            }
          }}
        >
          <Link.Trigger>
            {place === "lead" ? (
              <ListLead
                {...accessibility}
                accessibilityState={{ selected: open }}
                description={
                  running
                    ? t("timerRunning")
                    : activity !== undefined &&
                      t("lastActive", { time: activity })
                }
                media={
                  <MatterTile matter={matter} size={MATTER_LEAD_TILE_SIZE} />
                }
                title={matter.name}
              >
                {saveFailure}
              </ListLead>
            ) : (
              <ListItem
                {...accessibility}
                accessibilityState={{ selected: open }}
                media={<MatterTile matter={matter} />}
              >
                <ListItemContent
                  description={
                    (underClient
                      ? matter.reference
                      : matter.client?.displayName) || undefined
                  }
                  title={matter.name}
                  trailing={running ? t("timerRunning") : activity}
                >
                  {saveFailure}
                </ListItemContent>
              </ListItem>
            )}
          </Link.Trigger>
          {canAdd ? (
            <Link.Menu>
              <Link.MenuAction
                icon="checklist"
                onPress={() => {
                  router.push({
                    pathname: "/task/new",
                    params: { matterId: matter.id },
                  });
                }}
              >
                {t("newTask")}
              </Link.MenuAction>
              <Link.MenuAction icon="doc" onPress={pick}>
                {t("uploadDocument")}
              </Link.MenuAction>
              <Link.MenuAction
                hidden={!canScan()}
                icon="doc.viewfinder"
                onPress={scan}
              >
                {t("scanDocument")}
              </Link.MenuAction>
            </Link.Menu>
          ) : null}
        </Link>
      )}
    </SwipeRow>
  );
  return place === "lead" ? (
    row
  ) : (
    <ListSurface place={place}>{row}</ListSurface>
  );
};

/**
 * The swipe for a matter's timer. Starting pauses whichever timer was
 * running elsewhere, as the server keeps only one counting.
 */
const timerSwipe = ({
  labels,
  matterId,
  source,
  timer,
  write,
}: {
  labels: Readonly<Record<MatterTimerAction["type"], string>>;
  matterId: string;
  source: AccessTokenSource;
  timer: MatterTimerAction;
  write: (
    running: boolean,
    save: () => Promise<Result<unknown, ApiError>>,
  ) => void;
}): SwipeAction => {
  switch (timer.type) {
    case "start":
      return {
        icon: PlayIcon,
        label: labels.start,
        name: "startTimer",
        run: () => {
          write(
            true,
            async () =>
              await startTimer({ description: null, fetch, matterId, source }),
          );
        },
      };
    case "pause":
    case "resume":
      return {
        icon: timer.type === "pause" ? PauseIcon : PlayIcon,
        label: labels[timer.type],
        name: `${timer.type}Timer`,
        run: () => {
          write(
            timer.type === "resume",
            async () =>
              await toggleTimer({ fetch, source, timer: timer.timer }),
          );
        },
      };
    default:
      timer satisfies never;
      return panic("unknown matter timer action");
  }
};
