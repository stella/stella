import type { ReactNode } from "react";

import { useFormatter, useTranslations } from "use-intl";

import { DocumentMark } from "@stll/ui/document-mark";
import { CheckIcon, CloudIcon, LaptopIcon, LinkIcon } from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SidebarPreviewFrame } from "@stll/ui/sidebar-preview-frame";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DictationBubble } from "../dictation/DictationBubble";
import { DOT_SCOPE_PHASES } from "../dictation/dot-scope.logic";
import chromeIcon from "../shared/brand/google-chrome.svg";
import outlookIcon from "../shared/brand/microsoft-outlook.svg";
import wordIcon from "../shared/brand/microsoft-word.svg";
import { StellaAppIcon } from "../shared/StellaAppIcon";
import type { OnboardingSnapshot, TrayMenuEntry } from "./onboarding-types";
import { SAMPLE_SPEECH } from "./sample-speech";
import { OnStage } from "./SetupStage";
import { TrayLocationPreview } from "./TrayLocationPreview";

/**
 * The pictures beside the setup screens: each shows the feature the screen
 * sets up, at work on one made-up matter, and follows the choice made on
 * the screen. They are drawn from the design system, so they follow the
 * theme, and use the real icons of the apps they show.
 */
const Scene = ({ children, name }: { children: ReactNode; name: string }) => (
  <OnStage>
    <div className="absolute inset-0" data-setup-scene="" key={name}>
      {children}
    </div>
  </OnStage>
);

/** A scene of one group, held in the middle of the stage. */
const Centered = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <div className="absolute inset-0 grid content-center">
    <div className={cn("flex flex-col gap-3", className)}>{children}</div>
  </div>
);

const Surface = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <div
    className={cn(
      "bg-background dark:border-border rounded-xl shadow-lg dark:border",
      className,
    )}
  >
    {children}
  </div>
);

/** How much of a text the reader gets: all of it, a blur that says it is
 *  left out, or nothing. */
type Focus = "gone" | "hidden" | "shown";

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

const Focusable = ({
  children,
  className,
  focus,
}: {
  children: ReactNode;
  className?: string;
  focus: Focus;
}) => (
  <span className={className} data-setup-focus={focus}>
    {children}
  </span>
);

const AppIcon = ({ className, src }: { className?: string; src: string }) => (
  <img
    alt=""
    className={cn("size-8 shrink-0 object-contain", className)}
    draggable={false}
    src={src}
  />
);

/** The bubble a dictation shows, hearing a sample phrase. */
const SampleDictation = ({ className }: { className?: string }) => {
  const t = useTranslations("dictation.preview");
  return (
    <DictationBubble
      className={cn("w-56 shadow-xl", className)}
      loudnessRef={SAMPLE_SPEECH}
      stage={{ label: t("listening"), phase: DOT_SCOPE_PHASES.listening }}
    />
  );
};

const useMatterName = () => useTranslations("activity")("welcomePreviewMatter");

/** Larger than the stage on purpose: it runs off the edge, as an open
 *  document does. */
const DocumentSheet = ({ className }: { className: string }) => {
  const t = useTranslations("onboarding.scenes");
  const matter = useMatterName();
  return (
    <Surface className={cn("flex flex-col overflow-hidden", className)}>
      <span className="flex items-center gap-2 border-b px-5 py-3 text-sm font-medium">
        <DocumentMark className="size-5 shrink-0" kind="word" />
        <PictureText>
          <bdi>{matter}.docx</bdi>
        </PictureText>
      </span>
      <span className="flex flex-col gap-5 py-8 ps-9 pe-34 text-base leading-relaxed">
        <span className="text-2xl font-light tracking-tight">{matter}</span>
        <span>{t("clauseTerm")}</span>
        <span className="-mx-3 rounded-lg bg-(--option-blue)/12 px-3 py-2">
          {t("clip")}
        </span>
        <span>{t("clauseRepairs")}</span>
      </span>
    </Surface>
  );
};

const SavedVersion = ({ className }: { className: string }) => {
  const t = useTranslations("onboarding.scenes");
  return (
    <Surface
      className={cn("flex items-center gap-3 py-3 ps-3 pe-5", className)}
    >
      <span className="bg-success/16 text-success-foreground grid size-8 place-items-center rounded-full">
        <CheckIcon className="size-4" />
      </span>
      <span className="text-sm font-medium">{t("versionSaved")}</span>
    </Surface>
  );
};

export const WelcomeScene = () => (
  <Scene name="welcome">
    <DocumentSheet className="absolute start-14 -end-24 top-18 -bottom-10" />
    <SavedVersion className="absolute start-8 bottom-32" />
    <SampleDictation className="absolute end-8 bottom-12" />
  </Scene>
);

/** The web app's own sidebar: the matters come into focus once this
 *  computer is connected to them. */
export const ConnectScene = ({ linked }: { linked: boolean }) => {
  const t = useTranslations("onboarding.scenes");
  const lease = useMatterName();
  const focus = linked ? "shown" : "hidden";
  const matters = [
    lease,
    t("matterShares"),
    t("matterEmployment"),
    t("matterTrademark"),
  ];
  return (
    <Scene name="connect">
      <div className="absolute inset-0 grid place-items-center">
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
              <Focusable className="min-w-0" focus={focus}>
                <PictureText>{name}</PictureText>
              </Focusable>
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
  <Surface
    className={cn(
      "flex items-center gap-4 p-4 transition-[opacity,scale] duration-300 ease-out motion-reduce:transition-none",
      allowed ? "scale-100" : "scale-96 opacity-64",
    )}
  >
    <StellaAppIcon className="size-10 rounded-lg" />
    <Focusable
      className="flex min-w-0 flex-1 flex-col gap-0.5"
      focus={allowed ? "shown" : "hidden"}
    >
      {children}
    </Focusable>
  </Surface>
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

/** Where a clip sits while the clips are one pile: pulled up under the first
 *  and a little smaller, with the pile in the middle of the picture. */
const foldedClip = (index: number, count: number) => {
  const rise = ((count - 1) / 2 - index) * 3.25;
  return `translateY(${String(rise)}rem) scale(${String(1 - index * 0.04)})`;
};

/** The clips, fanned out while the shortcut's keys are down. */
export const ClipboardScene = ({ pressed }: { pressed: boolean }) => {
  const t = useTranslations("onboarding.scenes");
  const matter = useMatterName();
  const clips = [
    { content: t("clip"), id: "clause", icon: null },
    {
      content: <bdi>eur-lex.europa.eu</bdi>,
      id: "link",
      icon: <LinkIcon className="text-muted-foreground size-5 shrink-0" />,
    },
    {
      content: <bdi>{matter}.pdf</bdi>,
      id: "file",
      icon: <DocumentMark className="size-6 shrink-0" kind="pdf" />,
    },
    { content: t("typed"), id: "sentence", icon: null },
  ];
  return (
    <Scene name="clipboard">
      <Centered className="mx-12">
        {clips.map(({ content, icon, id }, index) => (
          <div
            className="relative transition-transform duration-300 ease-out motion-reduce:transition-none"
            key={id}
            style={{
              transform: pressed ? undefined : foldedClip(index, clips.length),
              zIndex: clips.length - index,
            }}
          >
            <Surface
              className={cn(
                "flex min-h-16 items-center gap-3 px-5 py-4 text-sm leading-relaxed ring-2 transition-shadow duration-300",
                index === 0 && pressed
                  ? "ring-(--option-blue)"
                  : "ring-transparent",
              )}
            >
              {icon}
              <PictureText className="flex-1">{content}</PictureText>
            </Surface>
          </div>
        ))}
      </Centered>
    </Scene>
  );
};

export const SpeakScene = () => {
  const t = useTranslations("onboarding.scenes");
  const matter = useMatterName();
  return (
    <Scene name="speak">
      <Centered className="mx-12 gap-0">
        <Surface className="px-7 pt-5 pb-20">
          <span className="flex items-center gap-3 border-b pb-4">
            <AppIcon className="size-6" src={outlookIcon} />
            <span className="text-sm font-medium">{matter}</span>
          </span>
          <span className="mt-6 block text-2xl leading-snug font-light tracking-tight">
            {t("typed")}
            <span
              className="ms-1 inline-block h-6 w-0.5 translate-y-1 bg-(--option-blue)"
              data-setup-caret=""
            />
          </span>
        </Surface>
        <SampleDictation className="-mt-7 self-center" />
      </Centered>
    </Scene>
  );
};

/** What was said and what is typed: cleaning up turns one into the other,
 *  and the chip says where the speech goes. */
export const CleanupScene = ({
  cleanup,
  destination,
}: {
  cleanup: boolean;
  destination: "cloud" | "local";
}) => {
  const t = useTranslations("onboarding.scenes");
  const transcriptionT = useTranslations(
    "onboarding.dictationSetup.transcription",
  );
  const places = [
    { icon: LaptopIcon, id: "local", label: transcriptionT("localTitle") },
    { icon: CloudIcon, id: "cloud", label: transcriptionT("cloudTitle") },
  ] as const;
  return (
    <Scene name="cleanup">
      <Centered className="mx-12 gap-5">
        <span className="flex items-center gap-3">
          <SampleDictation />
          <span className="grid text-sm">
            {places.map(({ icon: Icon, id, label }) => (
              <Focusable
                className="col-start-1 row-start-1 flex items-center gap-2"
                focus={id === destination ? "shown" : "gone"}
                key={id}
              >
                <Icon className="text-muted-foreground size-4 shrink-0" />
                {label}
              </Focusable>
            ))}
          </span>
        </span>
        <Surface className="grid p-7 text-2xl leading-snug font-light tracking-tight">
          <Focusable
            className="col-start-1 row-start-1"
            focus={cleanup ? "shown" : "gone"}
          >
            {t("typed")}
          </Focusable>
          <Focusable
            className="col-start-1 row-start-1"
            focus={cleanup ? "gone" : "shown"}
          >
            {t("heard")}
          </Focusable>
        </Surface>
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
    <Surface className={cn("p-5", className)}>
      <span className="flex items-center gap-2 text-sm">
        <SampleMatterIcon name={matter} />
        <PictureText className="flex-1 font-medium">{matter}</PictureText>
        <span className="text-muted-foreground">{t("activityStoryDraft")}</span>
        <span className="font-medium tabular-nums">
          {activityT("hours", {
            hours: format.number(SAMPLE_HOURS, { minimumFractionDigits: 1 }),
          })}
        </span>
      </span>
      <span className="text-muted-foreground mt-2 block text-sm leading-relaxed">
        {scenesT("entry")}
      </span>
    </Surface>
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
      <Surface className="flex flex-col gap-5 p-6 pb-14">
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
      </Surface>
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
          <Surface className="flex items-center gap-4 p-5" key={id}>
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
          </Surface>
        ))}
      </Centered>
    </Scene>
  );
};

/** The app's own menu, open where the OS reports its icon, over the
 *  document being worked on. */
export const DoneScene = ({
  highlighted,
  icons,
  menu,
  trayLocation,
}: {
  highlighted: TrayMenuEntry["feature"];
  icons: OnboardingSnapshot["menuBarIcons"];
  menu: OnboardingSnapshot["trayMenu"];
  trayLocation: OnboardingSnapshot["trayLocation"];
}) =>
  trayLocation === null ? (
    <WelcomeScene />
  ) : (
    <Scene name="done">
      <TrayLocationPreview
        highlighted={highlighted}
        icons={icons}
        location={trayLocation}
        menu={menu}
      >
        <DocumentSheet className="absolute start-14 -end-24 top-32 -bottom-10" />
      </TrayLocationPreview>
    </Scene>
  );
