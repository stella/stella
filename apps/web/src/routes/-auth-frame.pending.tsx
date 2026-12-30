import type { ComponentType, CSSProperties, ReactNode, SVGProps } from "react";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import { BRAND_CLAIM } from "@stll/brand/claim";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { GlobeIcon, MonitorIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { StellaWordmark } from "@stll/ui/stella-wordmark";
import { useScreenHeight } from "@stll/ui/use-screen-height";

import {
  PendingText,
  PendingTextBar,
  useIntlMounted,
} from "@/components/pending-text";
import { PickerTriggerPending } from "@/components/picker-trigger.pending";
import { useMessageLocale } from "@/i18n/message-locale";

export const AuthPickersPending = () => (
  <>
    <PickerTriggerPending icon={MonitorIcon} />
    <PickerTriggerPending icon={GlobeIcon} />
  </>
);

const roomStyle = (height: number): CSSProperties & { "--room": string } => ({
  "--room": `${String(height)}px`,
});

const Claim = () => BRAND_CLAIM[useMessageLocale()];

/** The claim in the reader's language, and a bar until that is known. */
const ClaimText = () =>
  useIntlMounted() ? <Claim /> : <PendingTextBar className="w-72" />;

/**
 * The sign-in frame. From the `lg` breakpoint it is two columns that fill the
 * viewport without page scroll: the wordmark, the tagline and an optional
 * note on the left, the page on the right (which scrolls on its own only if
 * it outgrows a short window). Both columns hang from one line,
 * `--auth-anchor` below the row's top: the tagline's headline and the page's
 * heading start on it, so the two read as one row and the heading stays put
 * from one step to the next whatever each step's height. Anything a step
 * shows above its heading (an organization's logo and eyebrow) sits in the
 * space above the line, which is why the line never rises above 7rem. Below
 * `lg`, one column that scrolls, with the note after the page. There the line
 * puts a step in the optical middle of what the phone's keyboard leaves
 * (`--room`), so the keyboard covers neither the field nor its button.
 * On desktop the consent step uses the available height to keep both
 * answers together. A long request starts at the top and can still scroll.
 */
export const AuthFrameShell = ({
  children,
  note,
  pickers,
  notice,
  wordmark: Wordmark = StellaWordmark,
}: {
  children: ReactNode;
  note?: ReactNode;
  pickers?: ReactNode;
  notice?: ReactNode;
  wordmark?: ComponentType<SVGProps<SVGSVGElement>>;
}) => {
  const screenHeight = useScreenHeight();
  return (
    <div className="auth-gradient flex min-h-dvh shrink-0 flex-col px-8 lg:h-dvh lg:min-h-0 lg:overflow-hidden lg:px-16 xl:px-24">
      <header className="flex flex-wrap items-center justify-between gap-4 pt-10">
        <a
          aria-label="Stella"
          className="inline-flex transition-opacity hover:opacity-80"
          href={sanitizeHref(publicSiteUrl("home"))}
        >
          <Wordmark className="text-foreground h-6 w-auto" />
        </a>
        <div className="flex items-center gap-2">
          {pickers ?? <AuthPickersPending />}
        </div>
      </header>
      {notice}
      <main style={screenHeight > 0 ? roomStyle(screenHeight) : undefined}>
        <div className="hidden lg:col-start-1 lg:row-start-1 lg:flex lg:flex-col lg:pt-(--auth-anchor)">
          <p
            data-auth-headline=""
            className="text-foreground max-w-xl text-[2.75rem] leading-[1.15] font-light tracking-tight"
          >
            <ClaimText />
          </p>
          <p className="text-muted-foreground mt-5 max-w-md text-base">
            <PendingText barClassName="w-64" id="auth.subtitle" />
          </p>
        </div>
        {/* Scrolls on its own only beside the tagline. Below `lg` the page
            scrolls: a second scroller there takes the swipe, and the answers
            stay out of reach under the browser's toolbar. */}
        <ScrollArea
          axis="vertical"
          className="lg:col-start-2 lg:row-span-2 lg:row-start-1 max-lg:[&>[data-slot=scroll-area-scrollbar]]:hidden max-lg:[&>[data-slot=scroll-area-viewport]]:overflow-visible!"
        >
          <div className="flex w-full min-w-0 justify-center pt-(--auth-step-anchor) lg:min-h-full lg:items-start">
            {children}
          </div>
        </ScrollArea>
        {note !== undefined && note !== null && (
          <p className="text-muted-foreground max-w-md self-center text-xs leading-relaxed empty:hidden lg:col-start-1 lg:row-start-2 lg:self-end">
            {note}
          </p>
        )}
      </main>
    </div>
  );
};
