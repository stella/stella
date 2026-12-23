import { panic } from "better-result";
import { useLocale, useTranslations } from "use-intl";

import { DocumentMark } from "@stll/ui/document-mark";
import { ScrollArea } from "@stll/ui/scroll-area";

import { DESKTOP_FEATURES } from "../shared/desktop-features";
import type { DesktopFeature } from "../shared/desktop-features";
import { FeatureIcon } from "../shared/FeatureIcon";
import { formatShortcut } from "../shared/shortcut-keys";
import { StellaAppIcon } from "../shared/StellaAppIcon";
import {
  DESKTOP_PLATFORM,
  useClipboardShortcut,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { FeatureRow } from "./FeatureRow";
import { reportOnboardingFailure } from "./onboarding-telemetry";
import type { OnboardingSnapshot } from "./onboarding-types";
import { WelcomeScene } from "./SetupScenes";
import type { StepProps } from "./step-props";
import { StepFooter } from "./StepFooter";

/** The first screen: what the app does, one row per feature in the order
 *  every surface lists the features in. */
export const WelcomeStep = ({ onContinue, snapshot }: StepProps) => {
  const t = useTranslations("onboarding");
  const locale = useLocale();
  const layout = useKeyboardLayout();
  const [shortcut] = useClipboardShortcut(reportOnboardingFailure);
  const clipboardShortcut = shortcut
    ? formatShortcut({
        keys: shortcut.keys,
        layout,
        locale,
        platform: DESKTOP_PLATFORM,
      })
    : "";
  const shown = DESKTOP_FEATURES.filter((feature) =>
    offered(feature, snapshot),
  );

  return (
    <>
      <WelcomeScene />
      <StellaAppIcon className="size-14 rounded-xl shadow-lg" />
      <h1 className="mt-5 text-3xl font-light tracking-tight text-balance">
        {t("welcomeTitle")}
      </h1>
      <p className="text-muted-foreground mt-2 text-sm">{t("welcomeBody")}</p>
      {/* A long language scrolls the features, never the way on. */}
      <ScrollArea axis="vertical" className="mt-8">
        <ul className="flex flex-col gap-5">
          {shown.map((feature) => (
            <WelcomeFeature
              clipboardShortcut={clipboardShortcut}
              documentApp={snapshot.documentApp}
              feature={feature}
              key={feature}
            />
          ))}
        </ul>
      </ScrollArea>
      <StepFooter
        note={t("howBody")}
        primary={{ label: t("continue"), onAct: onContinue }}
      />
    </>
  );
};

const offered = (
  feature: DesktopFeature,
  snapshot: OnboardingSnapshot,
): boolean => {
  switch (feature) {
    case "documents":
    case "signing":
      return true;
    case "clipboard":
      return snapshot.clipboardAvailable;
    case "dictation":
      return snapshot.dictationAvailable;
    case "activity":
      return snapshot.activityAvailable;
    default:
      feature satisfies never;
      return panic("Unknown desktop feature.");
  }
};

const WelcomeFeature = ({
  clipboardShortcut,
  documentApp: app,
  feature,
}: {
  /** The clipboard history shortcut as this keyboard writes it. */
  clipboardShortcut: string;
  documentApp: OnboardingSnapshot["documentApp"];
  feature: DesktopFeature;
}) => {
  const t = useTranslations("onboarding");

  switch (feature) {
    case "documents":
      return (
        <FeatureRow
          description={t("howDocumentsBody")}
          icon={<DocumentMark className="size-5" kind="word" />}
          title={
            app ? t("howDocumentsNamed", { app: app.name }) : t("howDocuments")
          }
        />
      );
    case "clipboard":
      return (
        <FeatureRow
          description={t("howClipboardBody", { shortcut: clipboardShortcut })}
          icon={<FeatureIcon feature="clipboard" />}
          title={t("howClipboard")}
        />
      );
    case "signing":
      return (
        <FeatureRow
          description={t("howSigningBody")}
          icon={<FeatureIcon feature="signing" />}
          title={t("howSigning")}
        />
      );
    case "dictation":
      return (
        <FeatureRow
          description={t("howDictationBody")}
          icon={<FeatureIcon feature="dictation" />}
          title={t("howDictation")}
        />
      );
    case "activity":
      return (
        <FeatureRow
          description={t("howActivityBody")}
          icon={<FeatureIcon feature="activity" />}
          title={t("howActivity")}
        />
      );
    default:
      feature satisfies never;
      return panic("Unknown desktop feature.");
  }
};
