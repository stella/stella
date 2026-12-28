import type { ReactNode } from "react";

import { useFormatter, useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogDescription,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { FlutedGlass } from "@stll/ui/fluted-glass";
import { ImageIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import chrome from "../shared/brand/google-chrome.svg";
import outlook from "../shared/brand/microsoft-outlook.svg";
import word from "../shared/brand/microsoft-word.svg";
import { Keycaps } from "../shared/Keycaps";
import { shortcutKeycaps } from "../shared/shortcut-keys";
import {
  DESKTOP_PLATFORM,
  useClipboardShortcut,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import { ClipboardCardFooter, ClipboardCardFrame } from "./ClipboardCardFrame";

const Sample = ({
  children,
  icon,
  minutes,
  name,
  wide = false,
}: {
  children: ReactNode;
  icon?: string;
  minutes: number;
  name: string;
  wide?: boolean;
}) => {
  const format = useFormatter();
  return (
    <ClipboardCardFrame
      aria-current={!icon || undefined}
      className={cn("h-32 w-0 flex-1", wide && "max-[700px]:hidden")}
    >
      <div
        className={cn(
          "relative flex min-h-0 flex-1 items-center overflow-hidden text-sm",
          icon ? "px-3" : "bg-muted",
        )}
      >
        {icon ? (
          <TruncatedText lines={3} hint={false} className="wrap-break-word">
            {children}
          </TruncatedText>
        ) : (
          children
        )}
      </div>
      <ClipboardCardFooter className="h-9 gap-1.5 px-2.5 text-xs">
        {icon ? (
          <img src={icon} alt="" className="size-5 shrink-0" />
        ) : (
          <ImageIcon className="size-5 shrink-0" />
        )}
        <TruncatedText
          hint={false}
          className="min-w-0 flex-1 text-start font-medium"
        >
          {name}
        </TruncatedText>
        <span className="text-muted-foreground">
          {format.number(minutes, {
            style: "unit",
            unit: "minute",
            unitDisplay: "narrow",
          })}
        </span>
      </ClipboardCardFooter>
    </ClipboardCardFrame>
  );
};

export const ClipboardWelcomeDialog = ({
  onClose,
  onReadFailure,
  images,
}: {
  onClose: () => void;
  onReadFailure: (reason?: unknown) => void;
  images: boolean;
}) => {
  const t = useTranslations("clipboard");
  const scene = useTranslations("onboarding.scenes");
  const shortcutT = useTranslations("shortcut");
  const [shortcut] = useClipboardShortcut(onReadFailure);
  const layout = useKeyboardLayout();
  const locale = useLocale();
  const caps =
    shortcut?.registration === "active"
      ? shortcutKeycaps({
          keys: shortcut.keys,
          layout,
          locale,
          platform: DESKTOP_PLATFORM,
        })
      : [];
  const spoken = caps
    .map(({ id, label }) => {
      if (DESKTOP_PLATFORM === "mac") {
        switch (id) {
          case "shift":
            return t("welcomeKeyShift");
          case "super":
            return t("welcomeKeyCommand");
          case "control":
            return t("welcomeKeyControl");
          case "alt":
            return t("welcomeKeyOption");
          default:
            return label;
        }
      }
      return label;
    })
    .join(" ");
  const managed = shortcut?.registration === "managed";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogPopup
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
        className="bg-popover/94 max-w-232 border-0 shadow-2xl backdrop-blur-3xl"
        showCloseButton={false}
        viewportClassName="grid-rows-[1fr_auto_1fr]"
      >
        <DialogPanel
          className="px-5 pt-2.5 pb-4 max-[700px]:px-3"
          scrollFade={false}
        >
          <div className="flex flex-col items-center">
            {!managed ? (
              <DialogDescription className="sr-only">
                {t(
                  images
                    ? "welcomeCaptureDescription"
                    : "welcomeCaptureDescriptionTextOnly",
                )}
              </DialogDescription>
            ) : null}
            <span aria-hidden="true" className="text-muted-foreground text-xs">
              {t("welcomeExample")}
            </span>
            <div
              inert
              aria-hidden="true"
              className="clipboard-examples mt-1 mb-4 flex w-full gap-3"
            >
              <Sample minutes={1} name="Word" icon={word}>
                {scene("clip")}
              </Sample>
              <Sample minutes={3} name="Outlook" icon={outlook}>
                <bdi dir="ltr">C-248/26</bdi>
              </Sample>
              {images ? (
                <Sample
                  minutes={6}
                  name={DESKTOP_PLATFORM === "mac" ? "Preview" : "Photos"}
                >
                  <FlutedGlass variant="heavy" />
                </Sample>
              ) : null}
              <Sample minutes={9} name="Chrome" icon={chrome} wide={images}>
                <bdi dir="ltr">eur-lex.europa.eu</bdi>
              </Sample>
            </div>
            <DialogTitle className="mb-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-xl leading-(--text-xl--line-height) font-semibold max-[700px]:text-lg">
              {caps.length > 0 ? (
                <>
                  {t(images ? "welcomeTitle" : "welcomeHistory")}
                  <span aria-hidden="true">
                    <Keycaps caps={caps} />
                  </span>
                  <bdi dir="ltr" className="sr-only">
                    {spoken}
                  </bdi>
                </>
              ) : (
                <>
                  {t("welcomeHistory")}
                  {shortcut ? (
                    <span className="text-muted-foreground text-desc font-normal">
                      {managed
                        ? shortcutT("managed")
                        : t(
                            shortcut.registration === "paused"
                              ? "welcomePaused"
                              : "welcomeUnavailable",
                          )}
                    </span>
                  ) : null}
                </>
              )}
            </DialogTitle>
            <Button autoFocus onClick={onClose} type="button">
              {managed ? t("close") : t("welcomeStart")}
            </Button>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};
