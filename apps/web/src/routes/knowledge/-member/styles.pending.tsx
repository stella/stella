import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { FileTextIcon, PlusIcon } from "@stll/ui/icons";
import {
  List,
  LIST_ITEM_ROW_CLASS,
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemMedia,
  ListItemSkeleton,
} from "@stll/ui/list-shell";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The page's column, in both phases. */
export const StyleSetsShell = ({ children }: { children: ReactNode }) => (
  <div className="flex min-h-0 flex-1 flex-col">
    {/* The bar above names the page, so its heading is only spoken. */}
    <h1 className="sr-only">
      <PendingText barClassName="w-28" id="styleSets.compose.library" />
    </h1>
    {children}
  </div>
);

/** The groups' stack, inside the scroll. */
export const StyleSetsBody = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-4 py-6">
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
  <ListGroup>
    <ListGroupHeader>
      <ListGroupHeading>
        <ListGroupTitle>{title}</ListGroupTitle>
      </ListGroupHeading>
      {Boolean(actions) && <ListGroupAction>{actions}</ListGroupAction>}
    </ListGroupHeader>
    <List data-slot="style-set-list">{children}</List>
  </ListGroup>
);

/** A style set's row: its document tile, name, the line under it and its
 *  actions. */
export const StyleSetRow = ({
  description,
  name,
  trailing,
}: {
  description: ReactNode;
  name: ReactNode;
  trailing: ReactNode;
}) => (
  <li className={LIST_ITEM_ROW_CLASS}>
    <ListItemMedia>
      <FileTextIcon />
    </ListItemMedia>
    <div className="flex min-w-0 flex-1 flex-col">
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

/** The house styles page while the organization's style sets load: the
 *  stella style, which every organization has, and placeholder rows. */
export const StyleSetsPending = framePendingView(() => {
  const cache = usePendingCache();
  const canCreate =
    cache !== null && cachedRoleGrants(cache, { styleSet: ["create"] });
  return (
    <StyleSetsShell>
      <div className="min-h-0 flex-1 overflow-hidden">
        <StyleSetsBody>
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
                <StyleSetDefaultBadge>
                  <PendingText
                    barClassName="w-10"
                    id="styleSets.compose.defaultStyle"
                  />
                </StyleSetDefaultBadge>
              }
            />
            {ROW_KEYS.map((key, index) => (
              <ListItemSkeleton index={index} key={key} media />
            ))}
          </StyleSetSection>
        </StyleSetsBody>
      </div>
    </StyleSetsShell>
  );
});
