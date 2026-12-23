import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { DocumentMark } from "@stll/ui/document-mark";
import {
  CaseLawIcon,
  CheckIcon,
  GlobeIcon,
  MonitorIcon,
  ScrollTextIcon,
  SearchIcon,
} from "@stll/ui/icons";
import { MatterIcon } from "@stll/ui/matter-icon";
import { SetupArrival } from "@stll/ui/setup-arrival";
import {
  SetupDocument,
  SetupDone,
  SetupFocus,
  SetupScene,
  SetupSurface,
} from "@stll/ui/setup-stage";
import type { SetupFocusState } from "@stll/ui/setup-stage";
import { StellaMark } from "@stll/ui/stella-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { AIProviderIcon } from "@/components/ai-provider-icons";
import { CatalogueEntryIcon } from "@/components/catalogue/catalogue-entry-icon";
import { useProviderLabel } from "@/components/use-provider-label";
import { UserIdentity } from "@/components/user-avatar";
import { useFormatter } from "@/i18n/formatting-context";
import { countryName } from "@/lib/jurisdictions";

import type { CountrySources } from "./country-sources.logic";
import { ONBOARDING_PICTURE_CLASS_NAME } from "./onboarding-layout.pending";
import { OnboardingSidebarFrame } from "./sidebar-preview.pending";

/** A picture grows with its stage, so it leads on a large screen too. */
const GROWING_PICTURE_CLASS_NAME =
  "@xl:zoom-125 @2xl:zoom-150 @4xl:zoom-175 @6xl:zoom-210";

/**
 * The pictures beside the onboarding steps: each shows what the step sets
 * up at work on one made-up matter, and follows the answer as it is given.
 * On a phone the picture sits above the text and fades out into it.
 */
const SceneGroup = ({
  children,
  name,
  width = "max-w-100",
}: {
  children: ReactNode;
  name: string;
  width?: string;
}) => (
  <SetupScene name={name}>
    <div className={ONBOARDING_PICTURE_CLASS_NAME}>
      <div
        className={cn(
          "flex w-full flex-col gap-3",
          GROWING_PICTURE_CLASS_NAME,
          width,
        )}
      >
        {children}
      </div>
    </div>
  </SetupScene>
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

const SampleMatter = ({ name }: { name: string }) => (
  <>
    <MatterIcon
      className="size-6 shrink-0"
      matter={{ color: null, id: name, name }}
    />
    <PictureText className="text-sm font-medium">{name}</PictureText>
  </>
);

/** The matter's own document, by the name it has as a file. */
const documentOf = (matter: string) => `${matter}.docx`;

const SampleDocument = ({ matter }: { matter: string }) => (
  <>
    <DocumentMark className="size-5 shrink-0" kind="word" />
    <PictureText className="text-sm">
      <bdi>{documentOf(matter)}</bdi>
    </PictureText>
  </>
);

/** The sidebar everyone in the team will open, named as it is typed. */
export const TeamScene = ({ teamName }: { teamName: string }) => {
  const t = useTranslations();
  const matters = [
    t("onboarding.scenes.matterLease"),
    t("onboarding.scenes.matterShares"),
    t("onboarding.scenes.matterEmployment"),
  ];
  return (
    <SceneGroup name="team" width="max-w-85">
      <OnboardingSidebarFrame
        label={(id) => t(id)}
        matters={matters.map((name) => (
          <div
            className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
            key={name}
          >
            <MatterIcon
              className="size-4 shrink-0"
              matter={{ color: null, id: name, name }}
            />
            <PictureText>{name}</PictureText>
          </div>
        ))}
        navLabel={(id) => <PictureText className="flex-1">{t(id)}</PictureText>}
        organization={
          teamName.trim() === "" ? undefined : (
            // A row, so a name in another script still starts where the row does.
            <span className="flex">
              <PictureText className="min-w-0 text-sm font-medium">
                {teamName}
              </PictureText>
            </span>
          )
        }
      />
    </SceneGroup>
  );
};

/** One question, and every place stella looks for its answer: the matter's
 *  own documents, then the sources of the chosen countries that have some. */
export const CountriesScene = ({
  countries,
}: {
  countries: readonly CountrySources[];
}) => {
  const t = useTranslations("onboarding.scenes");
  const words = useTranslations();
  const format = useFormatter();
  const hasCountries = countries.length > 0;
  return (
    <SceneGroup name="countries">
      <SetupSurface>
        <span className="flex items-center gap-3 px-4 py-3.5">
          <SearchIcon className="text-muted-foreground size-5 shrink-0" />
          <span className="text-sm text-balance">{t("question")}</span>
        </span>
      </SetupSurface>
      <SetupSurface className="overflow-hidden">
        <div className="flex flex-col divide-y">
          <SourceGroup
            // A phone has room for one: what was just chosen.
            className={cn(hasCountries && "max-md:hidden")}
            heading={t("yourDocuments")}
          >
            <Source icon={<DocumentMark className="size-5" kind="word" />}>
              <bdi>{documentOf(t("matterLease"))}</bdi>
            </Source>
            {hasCountries ? null : (
              <span className="text-muted-foreground ps-7.5 text-sm text-pretty">
                {t("clause")}
              </span>
            )}
          </SourceGroup>
          {countries.map(({ caseLaw, countryCode, legislation, registers }) => (
            <SourceGroup
              heading={countryName(countryCode, format.displayName)}
              key={countryCode}
            >
              {caseLaw ? (
                <Source icon={<CaseLawIcon className="size-5" />}>
                  {words("search.kinds.caseLaw")}
                </Source>
              ) : null}
              {legislation ? (
                <Source icon={<ScrollTextIcon className="size-5" />}>
                  {words("common.legislation")}
                </Source>
              ) : null}
              {registers.map(({ displayName, icon, iconUrl, kind, slug }) => (
                <Source
                  icon={
                    <CatalogueEntryIcon
                      icon={icon}
                      iconUrl={iconUrl ?? null}
                      kind={kind}
                      size={20}
                      slug={slug}
                    />
                  }
                  key={slug}
                >
                  {displayName}
                </Source>
              ))}
            </SourceGroup>
          ))}
        </div>
      </SetupSurface>
    </SceneGroup>
  );
};

const SourceGroup = ({
  children,
  className,
  heading,
}: {
  children: ReactNode;
  className?: string | undefined;
  heading: string;
}) => (
  <div className={cn("flex flex-col gap-2.5 px-4 py-3.5", className)}>
    <span className="text-muted-foreground text-xs font-medium">{heading}</span>
    <div className="flex flex-wrap gap-x-4 gap-y-2.5">{children}</div>
  </div>
);

/** One source, two to a line; a name too long for its half takes the line. */
const Source = ({
  children,
  icon,
}: {
  children: ReactNode;
  icon: ReactNode;
}) => (
  <span className="flex max-w-full min-w-[calc(50%-0.5rem)] items-center gap-2.5">
    <span className="text-muted-foreground flex size-5 shrink-0 items-center justify-center">
      {icon}
    </span>
    <PictureText className="text-sm">{children}</PictureText>
  </span>
);

/** The question about the lease, as someone asked it. */
const Question = () => {
  const t = useTranslations("onboarding.scenes");
  return (
    <SetupSurface className="max-w-[85%] self-end">
      <p className="px-4 py-3 text-sm">{t("question")}</p>
    </SetupSurface>
  );
};

/** The question about the lease, answered from its document. */
const Answer = ({
  answered = "shown",
  by,
  from,
}: {
  answered?: SetupFocusState;
  by: ReactNode;
  from: string;
}) => {
  const t = useTranslations("onboarding.scenes");
  const matter = t("matterLease");
  return (
    <>
      <Question />
      <SetupSurface>
        <div className="flex flex-col gap-4 p-5">
          <span className="flex items-center gap-2.5 text-sm font-medium">
            {by}
            <PictureText>{from}</PictureText>
          </span>
          <p className="text-base leading-relaxed">
            <SetupFocus focus={answered}>{t("clause")}</SetupFocus>
          </p>
          <span className="flex max-w-full items-center gap-2 self-start rounded-lg border px-3 py-2">
            <SampleDocument matter={matter} />
          </span>
        </div>
      </SetupSurface>
    </>
  );
};

/** The product goes by its name in every language. */
const PRODUCT_NAME = "stella";

/** The answer waits for whoever is to give it. */
export const UnansweredScene = () => (
  <SceneGroup name="unanswered">
    <Answer
      answered="hidden"
      by={<StellaMark className="size-5" />}
      from={PRODUCT_NAME}
    />
  </SceneGroup>
);

/** The answer comes into focus once the chosen provider has a key. */
export const ProviderScene = ({
  connected,
  provider,
}: {
  connected: boolean;
  provider: ProviderValue;
}) => {
  const providerLabel = useProviderLabel();
  return (
    <SceneGroup name="provider">
      <Answer
        answered={connected ? "shown" : "hidden"}
        by={<AIProviderIcon className="size-5" provider={provider} />}
        from={providerLabel(provider)}
      />
    </SceneGroup>
  );
};

/** An assistant goes by its name in every language. */
const SAMPLE_ASSISTANT = "Claude";

/** The answer comes from the person's own subscription, through the desktop
 *  app running beside it. */
export const SubscriptionScene = () => {
  const t = useTranslations();
  return (
    <SceneGroup name="subscription">
      <Answer
        by={<AIProviderIcon className="size-5" provider="anthropic" />}
        from={SAMPLE_ASSISTANT}
      />
      <SetupSurface className="w-3/5 self-end overflow-hidden">
        <div className="text-muted-foreground flex h-9 items-center gap-2 border-b px-3">
          <MonitorIcon className="size-4 shrink-0" />
          <PictureText className="text-xs font-medium">
            {t("settings.account.security.desktopApp")}
          </PictureText>
        </div>
        <div className="flex h-11 items-center gap-2.5 px-3">
          <AIProviderIcon className="size-5" provider="anthropic" />
          <PictureText className="flex-1 text-sm">
            {SAMPLE_ASSISTANT}
          </PictureText>
          <CheckIcon className="text-success size-4 shrink-0" />
        </div>
      </SetupSurface>
    </SceneGroup>
  );
};

const PICTURED_PEOPLE = 4;

/** The matter and the people on it: the person setting it up, by the name
 *  they go by, and each address as it is added. */
export const InviteScene = ({
  emails,
  name,
}: {
  emails: readonly string[];
  name: string;
}) => {
  const t = useTranslations();
  const invited = emails.slice(0, PICTURED_PEOPLE);
  return (
    <SharedMatter name="invite">
      <Person detail={t("common.you")} focus="shown" name={name} />
      {/* Colleagues out of focus, until there are real ones. */}
      {invited.length === 0 ? (
        <BlurredColleagues />
      ) : (
        invited.map((email) => (
          <Person focus="shown" key={email} name={email} />
        ))
      )}
      {emails.length > invited.length ? (
        <span className="text-muted-foreground ps-11 text-sm">
          +{emails.length - invited.length}
        </span>
      ) : null}
    </SharedMatter>
  );
};

/** The team's matter and the person who joins it, by the name they go by. */
export const JoinScene = ({ name }: { name: string }) => {
  const t = useTranslations("onboarding.scenes");
  const words = useTranslations();
  return (
    <div className={cn("absolute inset-0", GROWING_PICTURE_CLASS_NAME)}>
      <SetupArrival
        done={t("joined")}
        item={{ detail: words("common.you"), kind: "person", title: name }}
        matter={t("matterLease")}
      />
    </div>
  );
};

/** The team's matter, for someone who is not in it. */
export const OutsideScene = () => (
  <SharedMatter name="outside">
    <BlurredColleagues />
  </SharedMatter>
);

/** One matter, the people on it and its document. */
const SharedMatter = ({
  children,
  name,
}: {
  children: ReactNode;
  name: string;
}) => {
  const matter = useTranslations("onboarding.scenes")("matterLease");
  return (
    <SceneGroup name={name} width="max-w-90">
      <SetupSurface className="overflow-hidden">
        <div className="flex h-13 items-center gap-3 border-b px-4">
          <SampleMatter name={matter} />
        </div>
        <div className="flex flex-col gap-3 px-4 py-4">{children}</div>
        <div className="flex h-13 items-center gap-3 border-t px-4">
          <SampleDocument matter={matter} />
        </div>
      </SetupSurface>
    </SceneGroup>
  );
};

const BlurredColleagues = () => (
  <>
    <Person focus="hidden" name="Eva Svobodová" />
    <Person focus="hidden" name="Daniel Hart" />
  </>
);

const Person = ({
  detail,
  focus,
  name,
}: {
  detail?: string;
  focus: SetupFocusState;
  name: string;
}) => (
  <SetupFocus focus={focus}>
    <UserIdentity
      as="span"
      className="gap-3"
      name={name}
      nameClassName="font-normal"
      secondaryText={detail ?? null}
    />
  </SetupFocus>
);

/** A web page someone is reading, at an address no one can own. */
const SAMPLE_SITE = "registry.example";

/** What else stella works with, as the last step offers it. */
export type OnboardingApp = "browser" | "desktop";

export const AppScene = ({ app }: { app: OnboardingApp }) => {
  const t = useTranslations("onboarding.scenes");
  switch (app) {
    case "desktop":
      return (
        <SetupScene name="desktop">
          <SetupDocument
            className="absolute start-10 -end-24 top-17 -bottom-10 md:start-14 md:top-24"
            clause={t("clause")}
            clauseAfter={t("clauseAfter")}
            clauseBefore={t("clauseBefore")}
            matter={t("matterLease")}
          />
          {/* On a phone the stage is too low for it to sit under the words. */}
          <SetupDone
            className="absolute start-6 top-6 md:start-8 md:top-auto md:bottom-32"
            label={t("versionSaved")}
          />
        </SetupScene>
      );
    case "browser":
      return (
        <SceneGroup name="browser">
          <SetupSurface className="overflow-hidden">
            <div className="flex h-13 items-center gap-3 border-b px-4">
              <GlobeIcon className="text-muted-foreground size-5 shrink-0" />
              <PictureText className="text-muted-foreground text-sm">
                <bdi>{SAMPLE_SITE}</bdi>
              </PictureText>
            </div>
            <div className="flex flex-col gap-4 p-5">
              <span className="flex items-center gap-3">
                <SampleMatter name={t("matterLease")} />
              </span>
              <span className="text-base leading-relaxed">{t("clause")}</span>
            </div>
          </SetupSurface>
          <Question />
        </SceneGroup>
      );
    default:
      app satisfies never;
      return panic("Unknown app in the onboarding picture");
  }
};
