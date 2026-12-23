import { useState } from "react";
import type { ReactNode } from "react";

import { useLocale, useTranslations } from "use-intl";

import { ListItemDescription, ListItemMedia } from "@stll/ui/list";
import { Separator } from "@stll/ui/separator";

import { PermissionsSection } from "../mainview/PermissionsSection";
import { FEATURE_ICONS } from "../shared/FeatureIcon";
import { holdKeyCaps } from "../shared/hold-key";
import { IconRow } from "../shared/IconRow";
import { Keycaps } from "../shared/Keycaps";
import { PERMISSIONS } from "../shared/permissions";
import { shortcutKeycaps } from "../shared/shortcut-keys";
import type { DesktopPlatform } from "../shared/shortcut-keys";
import {
  DESKTOP_PLATFORM,
  useClipboardShortcut,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { DESKTOP_TELEMETRY_WINDOWS } from "../telemetry/desktop-telemetry";
import { reportOnboardingFailure } from "./onboarding-telemetry";
import type { OnboardingSnapshot } from "./onboarding-types";
import { DoneScene } from "./SetupScenes";
import { ScreenContent } from "./SetupScreenParts";
import { StepFooter } from "./StepFooter";
import { useDictation } from "./use-dictation";

type DoneStepProps = {
  onFinish: () => void;
  onOpenSettings: () => void;
  snapshot: OnboardingSnapshot;
};

const DONE_BODY = {
  mac: "doneBodyMac",
  other: "doneBodyOther",
  windows: "doneBodyWindows",
} as const satisfies Record<DesktopPlatform, string>;

/** What the last step lists, each with its item in the app's menu. */
type ReadyFeature = {
  caps: ReactNode;
  id: "activity" | "clipboard" | "dictation";
  title: string;
};

/**
 * The end of setup: what is ready and the keys that start it, then what
 * belongs to the app as a whole (Dictation and Activity ask for their own
 * permissions beside what they enable), beside where the
 * app sits. Pointing at a feature marks its item in the menu.
 */
export const DoneStep = ({
  onFinish,
  onOpenSettings,
  snapshot,
}: DoneStepProps) => {
  const t = useTranslations("onboarding");
  const appT = useTranslations();
  const locale = useLocale();
  const layout = useKeyboardLayout();
  const [shortcut] = useClipboardShortcut(reportOnboardingFailure);
  const dictation = useDictation().snapshot;
  const [pointed, setPointed] = useState<ReadyFeature["id"] | null>(null);
  const keyboard = { layout, locale, platform: DESKTOP_PLATFORM };
  const features: ReadyFeature[] = [];
  if (snapshot.clipboardAvailable) {
    features.push({
      caps: shortcut ? (
        <Keycaps caps={shortcutKeycaps({ keys: shortcut.keys, ...keyboard })} />
      ) : null,
      id: "clipboard",
      title: t("howClipboard"),
    });
  }
  if (snapshot.dictationAvailable && dictation?.enabled === true) {
    features.push({
      caps: (
        <Keycaps
          caps={holdKeyCaps({
            holdKey: dictation.holdKey,
            keys: dictation.keys,
            right: (key) => appT("dictation.holdKey.right", { key }),
            ...keyboard,
          })}
        />
      ),
      id: "dictation",
      title: t("howDictation"),
    });
  }
  if (snapshot.activityAvailable) {
    features.push({
      caps: null,
      id: "activity",
      title: t("howActivity"),
    });
  }
  return (
    <>
      <DoneScene
        highlighted={pointed ?? features.at(0)?.id ?? null}
        icons={snapshot.menuBarIcons}
        menu={snapshot.trayMenu}
        trayLocation={snapshot.trayLocation}
      />
      <h1 className="text-3xl font-light tracking-tight">{t("doneTitle")}</h1>
      <p className="text-muted-foreground mt-2 text-sm leading-relaxed text-pretty">
        {t(DONE_BODY[DESKTOP_PLATFORM])}
      </p>
      {/* Scrolls above the footer where a language or a scale needs more
          room than the window has. */}
      <ScreenContent>
        <div className="bg-card overflow-hidden rounded-xl border">
          <ul className="divide-y">
            {features.map(({ caps, id, title }) => {
              const Icon = FEATURE_ICONS[id];
              return (
                <li key={id}>
                  <IconRow
                    actions={caps}
                    className="hover:bg-accent transition-colors"
                    media={
                      <ListItemMedia>
                        <Icon />
                      </ListItemMedia>
                    }
                    onPointerEnter={() => setPointed(id)}
                    title={title}
                  >
                    <ListItemDescription>
                      {t(`ready.${id}`)}
                    </ListItemDescription>
                  </IconRow>
                </li>
              );
            })}
          </ul>
          {features.length > 0 ? <Separator /> : null}
          <PermissionsSection
            descriptions={{
              notifications: t("ready.notifications"),
              openAtLogin: t("ready.openAtLogin"),
            }}
            media="symbol"
            only={PERMISSIONS.filter(
              (permission) =>
                !snapshot.activityPermissions.includes(permission) &&
                !snapshot.dictationPermissions.includes(permission),
            )}
            window={DESKTOP_TELEMETRY_WINDOWS.onboarding}
          />
        </div>
      </ScreenContent>
      <StepFooter
        primary={{ label: t("done"), onAct: onFinish }}
        secondary={{ label: t("openSettings"), onAct: onOpenSettings }}
      />
    </>
  );
};
