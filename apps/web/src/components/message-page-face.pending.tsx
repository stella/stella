import type { ReactNode, Ref } from "react";

import { Heading } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

/**
 * The shape of a message: the text and the way on a little above the middle.
 * The room above and below keeps its share, so opening the details moves
 * nothing over them.
 */
export const MessagePageFace = ({
  actions,
  description,
  details,
  headingId,
  headingRef,
  logo,
  role,
  title,
}: {
  actions?: ReactNode;
  description: ReactNode;
  details?: ReactNode;
  headingId?: string | undefined;
  headingRef?: Ref<HTMLHeadingElement> | undefined;
  /** Shown only where no frame around the page has one. */
  logo?: ReactNode;
  role?: "alert" | undefined;
  title: ReactNode;
}) => (
  <div
    className="relative flex min-h-full flex-col px-6 sm:px-10"
    data-slot="message-page"
  >
    {logo !== undefined && (
      <div className="absolute start-6 top-0 flex h-20 items-center sm:start-10">
        {logo}
      </div>
    )}
    <div
      className={cn(
        "shrink-0 grow-[4] basis-0",
        logo === undefined ? "min-h-6" : "min-h-20",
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
      {actions !== undefined && (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
          {actions}
        </div>
      )}
    </section>
    <div
      className={cn(
        "shrink-0 grow-[5] basis-0",
        details === undefined ? "min-h-6" : "min-h-40",
      )}
    >
      {details}
    </div>
  </div>
);
