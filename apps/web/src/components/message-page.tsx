import { use } from "react";
import type { ReactNode, Ref } from "react";

import { useTranslations } from "use-intl";

import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { Heading } from "@stll/ui/heading";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { StandsAloneContext } from "@/components/page-main";
import { StellaWordmark } from "@/components/stella-wordmark";

type MessagePageProps = {
  /** What happened, as a fact. */
  title: string;
  description: ReactNode;
  /** The way on: the main button first, a quieter one after it. */
  actions: ReactNode;
  /** What only support needs. It opens downwards, under everything else. */
  details?: ReactNode;
  className?: string | undefined;
  /** Announces the message at once, for one that replaces a working page. */
  role?: "alert";
  headingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
};

/**
 * What stands in place of a page that cannot be shown: one fact, one line and
 * the way on, a little above the middle. The room above and below keeps its
 * share, so opening the details moves nothing over them. The logo shows only
 * where no frame around the page has one.
 */
export const MessagePage = ({
  title,
  description,
  actions,
  details,
  className,
  role,
  headingId,
  headingRef,
}: MessagePageProps) => {
  const standsAlone = use(StandsAloneContext);
  return (
    <ScrollArea axis="vertical" className={cn("flex-1", className)}>
      <div
        className="relative flex min-h-full flex-col px-6 sm:px-10"
        data-slot="message-page"
      >
        {standsAlone && (
          <div className="absolute start-6 top-0 flex h-20 items-center sm:start-10">
            <StellaWordmark className="h-5 w-auto" />
          </div>
        )}
        <div
          className={cn(
            "shrink-0 grow-[4] basis-0",
            standsAlone ? "min-h-20" : "min-h-6",
          )}
        />
        <section
          aria-labelledby={headingId}
          className="mx-auto flex w-full max-w-md shrink-0 flex-col items-center text-center"
          role={role}
        >
          <Heading
            id={headingId}
            level={1}
            ref={headingRef}
            tabIndex={headingRef === undefined ? undefined : -1}
            variant="display"
          >
            {title}
          </Heading>
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed text-balance">
            {description}
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            {actions}
          </div>
        </section>
        <div
          className={cn(
            "shrink-0 grow-[5] basis-0",
            details === undefined ? "min-h-6" : "min-h-40",
          )}
        >
          {details !== undefined && <MessageDetails>{details}</MessageDetails>}
        </div>
      </div>
    </ScrollArea>
  );
};

const MessageDetails = ({ children }: { children: ReactNode }) => {
  const t = useTranslations();
  return (
    <Accordion className="mx-auto mt-6 w-full max-w-xs">
      <AccordionItem value="details">
        <AccordionTrigger align="center" size="compact" variant="muted">
          {t("common.details")}
        </AccordionTrigger>
        <AccordionPanel size="compact">
          <div className="flex flex-col items-center gap-3">{children}</div>
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
};
