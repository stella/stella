import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { CogIcon, FileTextIcon, PlusIcon } from "@stll/ui/icons";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

export const StyleSetsShell = ({
  children,
  description,
  title,
}: {
  children: ReactNode;
  description: ReactNode;
  title: ReactNode;
}) => (
  <div className="flex min-h-0 flex-1 flex-col">
    <div className="border-b px-6 py-3">
      <Heading level={1} variant="label">
        {title}
      </Heading>
      <p className="text-muted-foreground text-xs">{description}</p>
    </div>
    {children}
  </div>
);

export const StyleSetSection = ({
  actions,
  children,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  title: ReactNode;
}) => (
  <section className="border-t py-4 first:border-t-0">
    <div className="flex flex-wrap items-center justify-between gap-3 px-6">
      <Heading level={2} variant="label">
        {title}
      </Heading>
      {actions}
    </div>
    {children}
  </section>
);

/** The list of style sets. */
export const StyleSetList = ({ children }: { children: ReactNode }) => (
  <ul className="divide-y" data-slot="style-set-list">
    {children}
  </ul>
);

/** A style set's row: its document tile, name, the line under it and its
 *  actions. */
export const StyleSetRow = ({
  description,
  name,
  placeholder = false,
  trailing,
  trailingLine = "shared",
}: {
  description: ReactNode;
  name: ReactNode;
  /** A row standing in for one that loads: hidden from assistive tech. */
  placeholder?: boolean | undefined;
  trailing: ReactNode;
  /** Where a phone puts the actions: beside the words, or on a line of their
   *  own under them. */
  trailingLine?: "own" | "shared" | undefined;
}) => (
  <li
    aria-hidden={placeholder || undefined}
    className={cn(
      "flex items-center gap-3 px-6 py-4",
      trailingLine === "own" && "max-sm:flex-wrap",
    )}
  >
    <div className="bg-muted hidden size-10 shrink-0 items-center justify-center rounded-lg sm:flex">
      <FileTextIcon className="text-muted-foreground size-5" />
    </div>
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col",
        trailingLine === "own" && "max-sm:basis-full",
      )}
    >
      {name}
      {description}
    </div>
    {trailing}
  </li>
);

/** The default badge on the stella style's row. */
export const StyleSetDefaultBadge = ({ children }: { children: ReactNode }) => (
  <span className="bg-muted rounded-full px-2 py-1 text-xs font-medium">
    {children}
  </span>
);

const ROW_KEYS = ["a", "b", "c"];
const NAME_WIDTHS = ["w-40", "w-52", "w-32"];

/** The house styles page while the organization's style sets load: the
 *  stella style, which every organization has, and placeholder rows. */
export const StyleSetsPending = framePendingView(() => {
  const cache = usePendingCache();
  const canCreate =
    cache !== null && cachedRoleGrants(cache, { styleSet: ["create"] });
  return (
    <StyleSetsShell
      description={
        <PendingText barClassName="w-72" id="styleSets.compose.description" />
      }
      title={<PendingText barClassName="w-28" id="styleSets.compose.library" />}
    >
      <div className="min-h-0 flex-1 overflow-hidden">
        <StyleSetSection
          title={
            <PendingText barClassName="w-28" id="styleSets.compose.saved" />
          }
        >
          <div className="px-6 pt-2">
            <InlineSkeleton className="h-4 w-52" />
          </div>
        </StyleSetSection>
        <StyleSetSection
          title={<PendingText barClassName="w-24" id="styleSets.title" />}
          actions={
            canCreate && (
              <ButtonFace size="xs" variant="ghost">
                <PlusIcon />
                <PendingText barClassName="w-8" id="common.add" />
              </ButtonFace>
            )
          }
        >
          <StyleSetList>
            <StyleSetRow
              description={
                <span className="text-muted-foreground text-xs">
                  <TruncatedTextFace>
                    <PendingText
                      barClassName="w-48"
                      id="styleSets.stellaDescription"
                    />
                  </TruncatedTextFace>
                </span>
              }
              name={
                <span className="text-sm font-medium">
                  <TruncatedTextFace>
                    <PendingText
                      barClassName="w-24"
                      id="styleSets.stellaStyle"
                    />
                  </TruncatedTextFace>
                </span>
              }
              trailing={
                <div className="flex items-center gap-2">
                  <StyleSetDefaultBadge>
                    <PendingText
                      barClassName="w-10"
                      id="styleSets.compose.defaultStyle"
                    />
                  </StyleSetDefaultBadge>
                  {canCreate && (
                    <ButtonFace size="icon-xs" variant="ghost">
                      <CogIcon />
                    </ButtonFace>
                  )}
                </div>
              }
            />
            {ROW_KEYS.map((key, index) => (
              <StyleSetRow
                description={
                  <span className="flex h-4 items-center">
                    <InlineSkeleton className="h-3 w-20" />
                  </span>
                }
                key={key}
                name={
                  <span className="flex h-5 items-center">
                    <InlineSkeleton
                      className={cn("h-3.5", NAME_WIDTHS[index])}
                    />
                  </span>
                }
                placeholder
                trailing={null}
              />
            ))}
          </StyleSetList>
        </StyleSetSection>
      </div>
    </StyleSetsShell>
  );
});
