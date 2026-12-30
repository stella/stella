import { useRef } from "react";
import type { ReactNode } from "react";

import { useFormatter, useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { usePrefersReducedMotion } from "@stll/ui/hooks/use-prefers-reduced-motion";
import { CheckIcon, CloudIcon, LaptopIcon } from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { EASE_OUT_CURVE } from "@stll/ui/motion";
import {
  SetupDocument,
  SetupDone,
  SetupFocus,
  SetupScene,
  SetupSurface,
} from "@stll/ui/setup-stage";
import type { SetupFocusState } from "@stll/ui/setup-stage";
import { SidebarPreviewFrame } from "@stll/ui/sidebar-preview-frame";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DictationBubble } from "../dictation/DictationBubble";
import { DOT_SCOPE_PHASES } from "../dictation/dot-scope.logic";
import chromeIcon from "../shared/brand/google-chrome.svg";
import outlookIcon from "../shared/brand/microsoft-outlook.svg";
import wordIcon from "../shared/brand/microsoft-word.svg";
import { StellaAppIcon } from "../shared/StellaAppIcon";
import { alignSpokenWords, useDictationFilm } from "./dictation-film";
import type { DictationFilmStage } from "./dictation-film";
import type { OnboardingSnapshot, TrayMenuEntry } from "./onboarding-types";
import { SAMPLE_SPEECH } from "./sample-speech";
import { OnStage, useStageInteractive } from "./SetupStage";
import { TrayLocationPreview } from "./TrayLocationPreview";

/**
 * The pictures beside the setup screens: each shows the feature the screen
 * sets up, at work on one made-up matter, and follows the choice made on
 * the screen. They are drawn from the design system, so they follow the
 * theme, and use the real icons of the apps they show.
 */
const Scene = ({ children, name }: { children: ReactNode; name: string }) => (
  <OnStage>
    <SetupScene name={name}>{children}</SetupScene>
  </OnStage>
);

/** A scene of one group, held in the middle of the stage. The column may be
 *  narrower than the longest line in it, so words wrap and the group stays on
 *  the stage. */
const Centered = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <div className="absolute inset-0 grid grid-cols-[minmax(0,1fr)] content-center">
    <div className={cn("flex flex-col gap-3", className)}>{children}</div>
  </div>
);

const PictureText = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <TruncatedText className={className} hint={false}>
    {children}
  </TruncatedText>
);

const AppIcon = ({ className, src }: { className?: string; src: string }) => (
  <img
    alt=""
    className={cn("size-8 shrink-0 object-contain", className)}
    draggable={false}
    src={src}
  />
);

/** The bubble a dictation shows, hearing a sample phrase. It leaves, as the
 *  real one does, once the text is typed. */
const SampleDictation = ({
  className,
  stage = "listening",
}: {
  className?: string;
  stage?: DictationFilmStage;
}) => {
  const t = useTranslations("dictation.preview");
  return (
    <DictationBubble
      className={cn(
        "w-max min-w-56 shrink-0 shadow-xl transition-opacity duration-300 motion-safe:data-[film=typed]:opacity-0",
        className,
      )}
      film={stage}
      loudnessRef={SAMPLE_SPEECH}
      stage={
        stage === "finishing"
          ? { label: t("finishing"), phase: DOT_SCOPE_PHASES.finishing }
          : { label: t("listening"), phase: DOT_SCOPE_PHASES.listening }
      }
      statuses={[t("listening"), t("finishing")]}
    />
  );
};

/** The sample phrase and the moment its film is at. `corrected`: the speaker
 *  changes a word on the way, for the cleanup to take out. `plain`: the
 *  sentence is said as it is typed. */
const useSamplePhrase = (said: "corrected" | "plain") => {
  const t = useTranslations("onboarding.scenes");
  const typed = t("typed");
  const heard = said === "plain" ? typed : t("heard");
  const words = alignSpokenWords(heard, typed);
  return { film: useDictationFilm(words.length), words };
};

type SamplePhrase = ReturnType<typeof useSamplePhrase>;

const dictatedState = (cleanup: boolean, stage: DictationFilmStage) => {
  if (!cleanup || stage === "listening") {
    return "heard";
  }
  return stage === "finishing" ? "dropping" : "clean";
};

const CLOSING_UP = { duration: 420, easing: EASE_OUT_CURVE };

/** Glides each kept word from where it stood to where it stands once the
 *  dropped ones are gone. */
const useClosingUp = (
  state: ReturnType<typeof dictatedState>,
  spoken: number,
) => {
  const still = usePrefersReducedMotion();
  const sentence = useRef<HTMLSpanElement>(null);
  const stood = useRef(new Map<HTMLElement, { x: number; y: number }>());
  useLayoutSyncEffect(() => {
    const kept =
      sentence.current?.querySelectorAll<HTMLElement>(
        "[data-spoken-word=kept]",
      ) ?? [];
    const places = new Map(
      Array.from(kept, (word) => [
        word,
        { x: word.offsetLeft, y: word.offsetTop },
      ]),
    );
    const glides: Animation[] = [];
    if (state === "clean" && !still) {
      for (const [word, now] of places) {
        const before = stood.current.get(word) ?? now;
        const glide = word.animate(
          [
            {
              translate: `${String(before.x - now.x)}px ${String(before.y - now.y)}px`,
            },
            { translate: "0 0" },
          ],
          CLOSING_UP,
        );
        glides.push(glide);
      }
    }
    stood.current = places;
    return () => {
      for (const glide of glides) {
        glide.cancel();
      }
    };
  }, [spoken, state, still]);
  return sentence;
};

const CARET_CLASS = "inline-block h-6 w-0.5 translate-y-1";

/** The room a sentence takes, its words and its caret laid out as they are
 *  shown. */
const SentenceRoom = ({ words }: { words: readonly string[] }) => (
  <span className="invisible col-start-1 row-start-1" data-sentence-room="">
    {words.map((word, index) => (
      <span key={`${String(index)}-${word}`}>{word}</span>
    ))}
    <span className={CARET_CLASS} />
  </span>
);

/** The phrase as it is said, word by word. With the cleanup, the words it
 *  drops are crossed out and close up, and the sentence is left. */
const DictatedText = ({
  cleanup,
  phrase: { film, words },
}: {
  cleanup: boolean;
  phrase: SamplePhrase;
}) => {
  const state = dictatedState(cleanup, film.stage);
  const sentence = useClosingUp(state, film.spoken);
  return (
    <span className="grid" data-dictated-text={state}>
      {/* The card is as tall from the first word as it ever gets, so nothing
          moves around the sentence. */}
      <SentenceRoom words={words.map(({ heard }) => heard)} />
      <SentenceRoom words={words.flatMap(({ typed }) => typed ?? [])} />
      <span className="col-start-1 row-start-1" ref={sentence}>
        {words.slice(0, film.spoken).map((word) => (
          <span
            data-spoken-word={word.typed === null ? "dropped" : "kept"}
            key={word.id}
          >
            {state === "clean" ? (word.typed ?? word.heard) : word.heard}
          </span>
        ))}
        <span
          className={cn(CARET_CLASS, "bg-(--option-blue)")}
          data-setup-caret=""
        />
      </span>
    </span>
  );
};

const useMatterName = () => useTranslations("activity")("welcomePreviewMatter");

/** The sample matter's document, its copied clause in it or yet to be. */
const DocumentSheet = ({
  className,
  clause,
  clauseText,
}: {
  className: string;
  clause?: SetupFocusState;
  clauseText?: string;
}) => {
  const t = useTranslations("onboarding.scenes");
  return (
    <SetupDocument
      className={className}
      clause={clauseText ?? t("clip")}
      clauseAfter={t("clauseRepairs")}
      clauseBefore={t("clauseTerm")}
      matter={useMatterName()}
      {...(clause === undefined ? {} : { clauseFocus: clause })}
    />
  );
};

const SavedVersion = ({ className }: { className: string }) => {
  const t = useTranslations("onboarding.scenes");
  return <SetupDone className={className} label={t("versionSaved")} />;
};

const SavedWorkScene = () => (
  <Scene name="saved-work">
    <DocumentSheet className="absolute start-14 -end-24 top-18 -bottom-10" />
    <SavedVersion className="absolute start-8 bottom-32" />
    <SampleDictation className="absolute end-8 bottom-12" />
  </Scene>
);

/** How far this computer is from the account: not connected, waiting for the
 *  sign-in in the browser, or connected. */
export type ConnectionState = "apart" | "joined" | "waiting";

/** The line between this computer and stella: two loose ends that meet, with
 *  a check where they do. */
const ConnectionLine = ({ connection }: { connection: ConnectionState }) => (
  <span
    className="relative flex h-20 w-8 flex-col items-center justify-between"
    data-setup-connection={connection}
  >
    <span data-setup-connection-end="" />
    <span data-setup-connection-end="" />
    <span className="absolute inset-0 grid place-items-center">
      <span
        className="col-start-1 row-start-1"
        data-setup-connection-pulse=""
      />
      <span
        className="bg-background col-start-1 row-start-1 grid size-8 place-items-center rounded-full shadow-md"
        data-setup-connection-check=""
      >
        <span className="bg-success/16 text-success-foreground grid size-8 place-items-center rounded-full">
          <CheckIcon className="size-4" />
        </span>
      </span>
    </span>
  </span>
);

/** This computer and the web app's own sidebar: the line between them closes
 *  and the matters come into focus once the two are connected. */
export const ConnectScene = ({
  connection,
}: {
  connection: ConnectionState;
}) => {
  const t = useTranslations("onboarding.scenes");
  const transcribeT = useTranslations("transcribe");
  const lease = useMatterName();
  const focus = connection === "joined" ? "shown" : "hidden";
  const matters = [lease, t("matterShares"), t("matterEmployment")];
  return (
    <Scene name="connect">
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <SetupSurface className="flex items-center gap-3 px-5 py-3.5">
          <LaptopIcon className="text-muted-foreground size-5 shrink-0" />
          <span className="text-sm font-medium">
            {transcribeT("result.thisComputer")}
          </span>
        </SetupSurface>
        <ConnectionLine connection={connection} />
        <SidebarPreviewFrame
          active="matters"
          labels={{
            chat: t("sidebar.chat"),
            library: t("sidebar.library"),
            matters: t("sidebar.matters"),
            search: t("sidebar.search"),
          }}
          matters={matters.map((name) => (
            <div
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
              key={name}
            >
              <SampleMatterIcon name={name} />
              <SetupFocus className="min-w-0" focus={focus}>
                <PictureText>{name}</PictureText>
              </SetupFocus>
            </div>
          ))}
          mattersHeading={t("sidebar.matters")}
          organization={
            <div className="text-muted-foreground text-sm font-medium">
              {t("sidebar.organization")}
            </div>
          }
        />
      </div>
    </Scene>
  );
};

/** A sample matter's tile, as every matter list draws it. */
const SampleMatterIcon = ({ name }: { name: string }) => (
  <MatterIcon
    className="size-4 shrink-0"
    matter={{ color: null, id: name, name }}
  />
);

const Notification = ({
  allowed,
  children,
}: {
  allowed: boolean;
  children: ReactNode;
}) => (
  <SetupSurface
    className={cn(
      "flex items-center gap-4 p-4 transition-[opacity,scale] duration-300 ease-out motion-reduce:transition-none",
      allowed ? "scale-100" : "scale-96 opacity-64",
    )}
  >
    <StellaAppIcon className="size-10 rounded-lg" />
    <SetupFocus
      className="flex min-w-0 flex-1 flex-col gap-0.5"
      focus={allowed ? "shown" : "hidden"}
    >
      {children}
    </SetupFocus>
  </SetupSurface>
);

/** The notifications this computer would show, in focus once allowed. */
export const PermissionsScene = ({ allowed }: { allowed: boolean }) => {
  const t = useTranslations("onboarding.scenes");
  const matter = useMatterName();
  return (
    <Scene name="permissions">
      <Centered className="mx-12">
        <Notification allowed={allowed}>
          <PictureText className="text-sm font-medium">
            {t("versionSaved")}
          </PictureText>
          <PictureText className="text-muted-foreground text-sm">
            <bdi>{matter}.docx</bdi>
          </PictureText>
        </Notification>
        <Notification allowed={allowed}>
          <PictureText className="text-sm font-medium">
            {t("draftReady")}
          </PictureText>
          <PictureText className="text-muted-foreground text-sm">
            {matter}
          </PictureText>
        </Notification>
      </Centered>
    </Scene>
  );
};

const MINUTES_AGO = -4;
const HOURS_AGO = -2;

export const SAMPLE_CLIP_COUNT = 3;

/** The three sample clip labels in visual order, shared between the scene and
 *  TryItStep's screen-reader announcement outside the aria-hidden stage. */
export const useSampleClipLabels = (): readonly string[] => {
  const t = useTranslations("onboarding.scenes");
  return [t("typed"), t("clip"), "eur-lex.europa.eu"];
};

/** One copied thing, laid out as the Clips window lays it out: what was
 *  copied, then the app it came from and when. */
const Clip = ({
  children,
  chosen,
  icon,
  onSelect,
  when,
}: {
  children: ReactNode;
  chosen: boolean;
  icon: string;
  onSelect?: () => void;
  when: string;
}) => (
  <Button
    className={cn(
      "bg-background hover:bg-background flex h-auto w-44 shrink-0 flex-col items-stretch justify-between gap-0 overflow-hidden rounded-2xl border-0 p-0 text-start font-normal shadow-xl ring-2 transition-[translate] duration-300 ease-out motion-reduce:transition-none",
      chosen ? "-translate-y-3 ring-(--option-blue)" : "ring-border/64",
    )}
    data-sample-clip-selected={chosen ? "true" : "false"}
    layout="wrap"
    onClick={onSelect}
    onMouseDown={(event) => {
      // Keep focus out of the aria-hidden stage so keyboard navigation continues.
      event.preventDefault();
    }}
    onPointerDown={(event) => {
      event.preventDefault();
    }}
    tabIndex={-1}
    variant="ghost"
  >
    <span className="flex-1 p-4 text-sm leading-5 text-pretty">{children}</span>
    <span className="bg-muted text-muted-foreground flex h-11 w-full items-center justify-between gap-2 border-t px-4 text-xs">
      <AppIcon className="size-5" src={icon} />
      {when}
    </span>
  </Button>
);

type ClipboardSceneProps = {
  onSelectClip?: (index: number) => void;
  open: boolean;
  pastedIndex?: number | null;
  selectedIndex?: number;
};

/** What was copied earlier, over the document being written. Pressing the
 *  shortcut opens the sample clipboard; arrows or clicks pick a clip, and
 *  Enter pastes it into the document. */
export const ClipboardScene = ({
  onSelectClip,
  open,
  pastedIndex = null,
  selectedIndex = 0,
}: ClipboardSceneProps) => {
  useStageInteractive(open);
  const labels = useSampleClipLabels();
  const locale = useLocale();
  const ago = new Intl.RelativeTimeFormat(locale, {
    numeric: "auto",
    style: "short",
  });
  const clips = [
    {
      content: labels[0],
      icon: outlookIcon,
      label: labels[0] ?? "",
      when: ago.format(MINUTES_AGO, "minute"),
    },
    {
      content: labels[1],
      icon: wordIcon,
      label: labels[1] ?? "",
      when: ago.format(HOURS_AGO, "hour"),
    },
    {
      content: <bdi>{labels[2]}</bdi>,
      icon: chromeIcon,
      label: labels[2] ?? "",
      when: ago.format(-1, "day"),
    },
  ] as const;
  const activeIndex = Math.max(0, Math.min(clips.length - 1, selectedIndex));
  const pastedClip = pastedIndex === null ? undefined : clips.at(pastedIndex);
  return (
    <Scene name="clipboard">
      <DocumentSheet
        className="absolute start-14 -end-24 top-14 -bottom-10"
        clause={pastedClip === undefined ? "gone" : "shown"}
        {...(pastedClip === undefined ? {} : { clauseText: pastedClip.label })}
      />
      {open ? (
        <div
          className="absolute start-8 bottom-12 flex h-52 gap-3"
          data-sample-clipboard="open"
        >
          {clips.map((clip, index) => (
            <Clip
              chosen={index === activeIndex}
              icon={clip.icon}
              key={clip.label}
              {...(onSelectClip === undefined
                ? {}
                : { onSelect: () => onSelectClip(index) })}
              when={clip.when}
            >
              {clip.content}
            </Clip>
          ))}
        </div>
      ) : null}
    </Scene>
  );
};

/** A dictation from its first word to the finished sentence. */
export const SpeakScene = () => {
  const phrase = useSamplePhrase("plain");
  const matter = useMatterName();
  return (
    <Scene name="speak">
      <Centered className="mx-12 gap-0">
        <SetupSurface className="px-7 pt-5 pb-20">
          <span className="flex items-center gap-3 border-b pb-4">
            <AppIcon className="size-6" src={outlookIcon} />
            <span className="text-sm font-medium">{matter}</span>
          </span>
          <span className="mt-6 block text-2xl leading-snug font-light tracking-tight">
            <DictatedText cleanup={false} phrase={phrase} />
          </span>
        </SetupSurface>
        <SampleDictation
          className="-mt-7 self-center"
          stage={phrase.film.stage}
        />
      </Centered>
    </Scene>
  );
};

/** The same dictation, and where the speech goes to become text. */
export const TranscriptionScene = ({
  destination,
}: {
  destination: "cloud" | "local";
}) => {
  const phrase = useSamplePhrase("plain");
  const transcriptionT = useTranslations(
    "onboarding.dictationSetup.transcription",
  );
  const places = [
    { icon: LaptopIcon, id: "local", label: transcriptionT("localTitle") },
    { icon: CloudIcon, id: "cloud", label: transcriptionT("cloudTitle") },
  ] as const;
  return (
    <Scene name="transcription">
      <Centered className="mx-12 gap-5">
        <span className="flex min-h-10 items-center justify-between gap-3">
          <span className="grid text-sm font-medium">
            {places.map(({ icon: Icon, id, label }) => (
              <SetupFocus
                className="col-start-1 row-start-1 flex items-center gap-2"
                focus={id === destination ? "shown" : "gone"}
                key={id}
              >
                <Icon className="text-muted-foreground size-4 shrink-0" />
                {label}
              </SetupFocus>
            ))}
          </span>
          <SampleDictation stage={phrase.film.stage} />
        </span>
        <SetupSurface className="p-7 text-2xl leading-snug font-light tracking-tight">
          <DictatedText cleanup={false} phrase={phrase} />
        </SetupSurface>
      </Centered>
    </Scene>
  );
};

/** A dictation in which the speaker changes a word: the cleanup crosses out
 *  what was taken back; without it, every word stays. */
export const CleanupScene = ({ cleanup }: { cleanup: boolean }) => {
  const phrase = useSamplePhrase("corrected");
  return (
    <Scene name="cleanup">
      <Centered className="mx-12 gap-5">
        <SampleDictation className="self-center" stage={phrase.film.stage} />
        <SetupSurface className="p-7 text-2xl leading-snug font-light tracking-tight">
          <DictatedText cleanup={cleanup} phrase={phrase} />
        </SetupSurface>
      </Centered>
    </Scene>
  );
};

/** Hours of the sample time entry. */
const SAMPLE_HOURS = 0.9;

const TimeEntry = ({ className }: { className: string }) => {
  const activityT = useTranslations("activity");
  const t = useTranslations("onboarding");
  const scenesT = useTranslations("onboarding.scenes");
  const format = useFormatter();
  const matter = useMatterName();
  return (
    <SetupSurface className={cn("p-5", className)}>
      <span className="flex justify-between gap-4 text-sm">
        <span className="text-muted-foreground">{t("activityStoryDraft")}</span>
        <span className="shrink-0 font-medium tabular-nums">
          {activityT("hours", {
            hours: format.number(SAMPLE_HOURS, { minimumFractionDigits: 1 }),
          })}
        </span>
      </span>
      <span className="mt-2 flex gap-2 text-sm font-medium">
        <span className="flex h-lh items-center">
          <SampleMatterIcon name={matter} />
        </span>
        <span className="min-w-0 text-pretty">{matter}</span>
      </span>
      <span className="text-muted-foreground mt-2 block text-sm leading-relaxed">
        {scenesT("entry")}
      </span>
    </SetupSurface>
  );
};

/** The sample day: when each app was in front, as shares of the day. */
const DAY = [
  { from: 0, icon: wordIcon, name: "Microsoft Word", share: 0.52 },
  { from: 0.3, icon: outlookIcon, name: "Outlook", share: 0.34 },
  { from: 0.56, icon: chromeIcon, name: "Google Chrome", share: 0.44 },
] as const;

const GROW_STEP_MS = 160;

export const ActivityScene = () => (
  <Scene name="activity">
    <Centered className="mx-12 gap-0">
      <SetupSurface className="flex flex-col gap-5 p-6 pb-14">
        {DAY.map(({ from, icon, name, share }, index) => (
          <span className="flex items-center gap-4" key={name}>
            <AppIcon src={icon} />
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="text-sm font-medium">{name}</span>
              <span className="bg-muted relative h-2 rounded-full">
                <span
                  className="absolute inset-y-0 rounded-full bg-(--option-blue)"
                  data-setup-grow=""
                  style={{
                    animationDelay: `${String(300 + index * GROW_STEP_MS)}ms`,
                    insetInlineStart: `${String(from * 100)}%`,
                    width: `${String(share * 100)}%`,
                  }}
                />
              </span>
            </span>
          </span>
        ))}
      </SetupSurface>
      <TimeEntry className="ring-border/64 mx-6 -mt-8 shadow-xl ring-1" />
    </Centered>
  </Scene>
);

/** The same three windows, with their titles in focus or left out. */
export const WindowTitlesScene = ({ titles }: { titles: boolean }) => {
  const t = useTranslations("onboarding.scenes");
  const matter = useMatterName();
  const rows = [
    {
      icon: wordIcon,
      id: "lease",
      name: "Microsoft Word",
      title: `${matter}.docx`,
    },
    { icon: outlookIcon, id: "mail", name: "Outlook", title: matter },
    {
      icon: wordIcon,
      id: "shares",
      name: "Microsoft Word",
      title: `${t("matterShares")}.docx`,
    },
  ];
  return (
    <Scene name="titles">
      <Centered className="mx-12">
        {rows.map(({ icon, id, name, title }, index) => (
          <SetupSurface className="flex items-center gap-4 p-5" key={id}>
            <AppIcon src={icon} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <PictureText className="text-sm font-medium">{name}</PictureText>
              <span
                className="text-muted-foreground w-fit max-w-full text-sm"
                data-setup-focus={titles ? "shown" : "hidden"}
                style={{ transitionDelay: `${String(index * 60)}ms` }}
              >
                <PictureText>
                  <bdi>{title}</bdi>
                </PictureText>
              </span>
            </span>
          </SetupSurface>
        ))}
      </Centered>
    </Scene>
  );
};

/** The app's own menu, open where the OS reports its icon, and nothing else:
 *  the screen says where the app lives. */
export const DoneScene = ({
  highlighted,
  icons,
  menu,
  taskbarDate,
  trayLocation,
}: {
  highlighted: TrayMenuEntry["feature"];
  icons: OnboardingSnapshot["menuBarIcons"];
  menu: OnboardingSnapshot["trayMenu"];
  taskbarDate: OnboardingSnapshot["taskbarDate"];
  trayLocation: OnboardingSnapshot["trayLocation"];
}) =>
  trayLocation === null ? (
    <SavedWorkScene />
  ) : (
    <Scene name="done">
      <TrayLocationPreview
        highlighted={highlighted}
        icons={icons}
        location={trayLocation}
        menu={menu}
        taskbarDate={taskbarDate}
      />
    </Scene>
  );
