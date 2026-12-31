import { Suspense, use, useState, useTransition } from "react";

import { Result } from "better-result";
import { Stack, useRouter } from "expo-router";
import { Platform, RefreshControl, ScrollView } from "react-native";
import { useTranslations } from "use-intl";

import { clockOf, elapsedSeconds } from "@stll/api-contract/timer-activity";
import { Button } from "@stll/ui/button";
import {
  ListGroupHeader,
  ListItem,
  ListItemContent,
  ListItemMedia,
  listPlace,
  ListSurface,
} from "@stll/ui/list";
import type { ListPlace } from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";
import {
  Sheet,
  SheetClose,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";

import { useChanged, useRevisedLoad } from "@/components/changes";
import { EmptyCard } from "@/components/empty-state-screen";
import { useLinkedScreen } from "@/components/linked-screen-header";
import { LoadFailedCard } from "@/components/load-failure";
import { MatterTile } from "@/components/matter-tile";
import { listContentStyle } from "@/components/screen-content";
import { TimerDetail } from "@/components/timer-detail";
import { barGlyph } from "@/components/ui/bar-glyph";
import { LucideGlyphs } from "@/components/ui/lucide-glyphs";
import { useNow } from "@/components/use-now";
import { useTimerChange } from "@/components/use-timer-change";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import { PlusIcon } from "@/icons.gen";
import { needsConsent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { listMatters } from "@/state/matters";
import type { MatterSummary } from "@/state/matters";
import { listTimers } from "@/state/timers";
import type { Timer } from "@/state/timers";
import { useAppColors, useUiColors } from "@/theme";

type TimersLoad = {
  readonly timers: Result<Timer[], ApiError>;
  /** The person's matters, by id, for the timers that have one. */
  readonly matters: ReadonlyMap<string, MatterSummary>;
};

/**
 * The person's time: the running timer opens the screen, the paused ones
 * stand under it, and the bar's "+" starts another.
 */
const TimersScreen = () => {
  const { state } = useSession();
  const t = useTranslations("timers");
  const router = useRouter();
  const colors = useAppColors();
  const { options } = useLinkedScreen({
    fallback: "/more",
    presentation: "push",
  });
  const openNewTimer = () => router.push("/timers/new");

  return (
    <>
      <Stack.Screen
        options={{
          ...options,
          title: t("title"),
          headerRight: () =>
            Platform.OS === "ios" ? null : (
              <Button
                accessibilityLabel={t("startTimer")}
                hitSlop={8}
                onPress={openNewTimer}
                size="icon-sm"
                variant="ghost"
              >
                <PlusIcon color={colors.text} size={22} />
              </Button>
            ),
        }}
      />
      {Platform.OS === "ios" ? (
        <Stack.Toolbar placement="right">
          <Stack.Toolbar.Button onPress={openNewTimer}>
            {barGlyph("plus")}
            <Stack.Toolbar.Label>{t("startTimer")}</Stack.Toolbar.Label>
          </Stack.Toolbar.Button>
        </Stack.Toolbar>
      ) : null}
      {state.status === "signed-in" ? (
        <TimersLoader source={state.source} />
      ) : null}
    </>
  );
};

const TimersLoader = ({ source }: { source: AccessTokenSource }) => {
  const { end } = useSession();
  const loadTimers = async (): Promise<TimersLoad> => {
    const [timers, matters] = await Promise.all([
      listTimers({ fetch, source }),
      listMatters({ fetch, source }),
    ]);
    if (Result.isError(timers) && timers.error._tag === "SignedOutError") {
      end(source);
    }
    return {
      timers,
      matters: new Map(
        Result.isOk(matters)
          ? matters.value.map((matter) => [matter.id, matter])
          : [],
      ),
    };
  };
  const [load, setLoad] = useRevisedLoad(loadTimers, ["timers"]);
  const [refreshing, startRefresh] = useTransition();
  const reload = () => {
    startRefresh(() => {
      setLoad(loadTimers());
    });
  };

  return (
    <Suspense fallback={<Loader className="flex-1" />}>
      <LoadedTimers
        load={load}
        onReload={reload}
        refreshing={refreshing}
        source={source}
      />
    </Suspense>
  );
};

const LoadedTimers = ({
  load,
  onReload,
  refreshing,
  source,
}: {
  load: Promise<TimersLoad>;
  onReload: () => void;
  refreshing: boolean;
  source: AccessTokenSource;
}) => {
  const colors = useAppColors();
  const changed = useChanged();
  const { matters, timers } = use(load);
  const now = useNow(
    Result.isOk(timers) &&
      timers.value.some(({ state }) => state === "running"),
  );

  // The session provider is already returning to sign-in.
  if (Result.isError(timers) && timers.error._tag === "SignedOutError") {
    return null;
  }

  return (
    <ScrollView
      className="bg-background flex-1"
      contentContainerStyle={listContentStyle(
        !Result.isOk(timers) || timers.value.length === 0,
      )}
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          onRefresh={onReload}
          refreshing={refreshing}
          tintColor={colors.muted}
        />
      }
    >
      <TimersBody
        matters={matters}
        now={now}
        onChanged={() => {
          changed("timers");
        }}
        onReload={onReload}
        source={source}
        timers={timers}
      />
    </ScrollView>
  );
};

/** The timers, or why there are none to show. */
const TimersBody = ({
  matters,
  now,
  onChanged,
  onReload,
  source,
  timers,
}: {
  matters: ReadonlyMap<string, MatterSummary>;
  now: number;
  onChanged: () => void;
  onReload: () => void;
  source: AccessTokenSource;
  timers: Result<Timer[], ApiError>;
}) => {
  const t = useTranslations("timers");
  const words = useTranslations("timerActivity");

  if (Result.isError(timers)) {
    // An organization without time billing answers the timers as forbidden
    // or missing; a sign-in without the scope is forbidden too, but asks for
    // consent. Anything else may pass on a retry.
    const { error } = timers;
    return error._tag === "ApiRequestError" &&
      !needsConsent(error) &&
      (error.status === 403 || error.status === 404) ? (
      <EmptyCard description={t("unavailable")} title={t("emptyTitle")} />
    ) : (
      <LoadFailedCard
        error={error}
        onRetry={onReload}
        retryLabel={t("retry")}
        title={t("loadFailed")}
      />
    );
  }
  if (timers.value.length === 0) {
    return (
      <EmptyCard
        action={<StartTimer label={t("startTimer")} />}
        title={t("emptyTitle")}
      />
    );
  }
  // The server keeps one timer running; it opens the screen.
  const running = timers.value.find(({ state }) => state === "running");
  const paused = timers.value.filter((timer) => timer !== running);
  const matterOf = (timer: Timer) =>
    timer.matterId === null || timer.matterId === undefined
      ? undefined
      : matters.get(timer.matterId);
  return (
    <>
      {running === undefined ? null : (
        <RunningTimer
          key={running.id}
          matterName={matterOf(running)?.name}
          now={now}
          onChanged={onChanged}
          source={source}
          timer={running}
        />
      )}
      {paused.length === 0 ? null : (
        <ListGroupHeader first={running === undefined}>
          {words("paused")}
        </ListGroupHeader>
      )}
      {paused.map((timer, index) => (
        <PausedTimerRow
          key={timer.id}
          matter={matterOf(timer)}
          now={now}
          onChanged={onChanged}
          place={listPlace(index, paused.length)}
          source={source}
          timer={timer}
        />
      ))}
    </>
  );
};

const RunningTimer = ({
  matterName,
  now,
  onChanged,
  source,
  timer,
}: {
  matterName: string | undefined;
  now: number;
  onChanged: () => void;
  source: AccessTokenSource;
  timer: Timer;
}) => {
  const { end } = useSession();
  const change = useTimerChange({
    onChanged,
    onSignedOut: () => {
      end(source);
    },
  });
  return (
    <TimerDetail
      change={change}
      matterName={matterName}
      now={now}
      source={source}
      timer={timer}
    />
  );
};

/** A paused timer: its time stands at its end; a tap opens it in full. */
const PausedTimerRow = ({
  matter,
  now,
  onChanged,
  place,
  source,
  timer,
}: {
  matter: MatterSummary | undefined;
  now: number;
  onChanged: () => void;
  place: ListPlace;
  source: AccessTokenSource;
  timer: Timer;
}) => {
  const words = useTranslations("timerActivity");
  const tabs = useTranslations("tabs");
  const ui = useUiColors();
  const { end } = useSession();
  const [open, setOpen] = useState(false);
  const change = useTimerChange({
    onChanged: () => {
      setOpen(false);
      onChanged();
    },
    onSignedOut: () => {
      end(source);
    },
  });
  const description = timer.description || words("noDescription");
  return (
    <ListSurface place={place}>
      <ListItem
        media={
          matter === undefined ? (
            <ListItemMedia>
              <LucideGlyphs color={ui.mutedForeground} name="timer" size={16} />
            </ListItemMedia>
          ) : (
            <MatterTile matter={matter} />
          )
        }
        onPress={() => {
          setOpen(true);
        }}
      >
        <ListItemContent
          description={matter?.name ?? words("noMatter")}
          title={description}
          trailing={clockOf(elapsedSeconds(timer, now))}
        />
      </ListItem>
      <Sheet onOpenChange={setOpen} open={open}>
        <SheetPopup>
          <SheetHeader>
            <SheetTitle>{words("paused")}</SheetTitle>
            <SheetClose>{tabs("close")}</SheetClose>
          </SheetHeader>
          <ScrollView alwaysBounceVertical={false}>
            <TimerDetail
              change={change}
              matterName={matter?.name}
              now={now}
              source={source}
              timer={timer}
            />
          </ScrollView>
        </SheetPopup>
      </Sheet>
    </ListSurface>
  );
};

const StartTimer = ({ label }: { label: string }) => {
  const router = useRouter();
  return (
    <Button
      onPress={() => {
        router.push("/timers/new");
      }}
    >
      {label}
    </Button>
  );
};

export default TimersScreen;
