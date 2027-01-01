import type { ReactNode } from "react";
// The playbooks page's shape: light presentational pieces only (a
// pending-safe module, see .oxlint-plugins/route-pending-component-policy.json),
// so the pending views draw them before any provider mounts.

import { ButtonFace, SearchFieldFace } from "@stll/ui/control-face";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemSkeleton,
} from "@stll/ui/list-shell";

import {
  CollectionCreateContent,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";

/** The page's toolbar row, for both phases. */
export const PLAYBOOKS_TOOLBAR_SLOT = "playbooks-toolbar";

/** The page's column: the toolbar row, then the groups. */
export const PlaybooksPageColumn = ({ children }: { children: ReactNode }) => (
  <div className="flex min-h-0 flex-1 flex-col">
    {/* The bar above names the page, so its heading is only spoken. */}
    <h1 className="sr-only">
      <PendingText barClassName="w-36" id="common.playbooks" />
    </h1>
    {children}
  </div>
);

/** The groups' stack inside the scroll, in both phases. */
export const PlaybooksPageBody = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6">
    {children}
  </div>
);

export const PLAYBOOK_STARTER_KEYS = ["a", "b", "c", "d"];
const PLAYBOOK_ROW_KEYS = ["a", "b", "c", "d", "e", "f"];

/**
 * Which playbooks page loads: a member's library, whose create action and
 * ready-made playbooks their role decides, or the published catalogue of
 * ready-made playbooks alone.
 */
type PlaybooksPagePendingProps =
  { page: "library"; canCreate: boolean } | { page: "catalogue" };

// Mirrors the playbooks page (toolbar, library rows, ready-made rows) so the
// page keeps its shape while the playbooks load.
export const PlaybooksPagePending = (props: PlaybooksPagePendingProps) => {
  const isLibrary = props.page === "library";
  const canCreate = isLibrary && props.canCreate;
  return (
    <PlaybooksPageColumn>
      <CollectionToolbarShell
        create={
          canCreate ? (
            <ButtonFace size="xs" variant="default">
              <CollectionCreateContent
                label={
                  <PendingText
                    barClassName="w-20"
                    id="knowledge.playbooks.createPlaybook"
                  />
                }
              />
            </ButtonFace>
          ) : null
        }
        search={
          <SearchFieldFace
            // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
            className="min-w-0 flex-1 @2xl/collection-toolbar:w-64 @2xl/collection-toolbar:flex-none"
            size="sm"
          >
            <PendingText
              barClassName="w-16"
              id="inspector.review.searchPlaybooks"
            />
          </SearchFieldFace>
        }
        slot={PLAYBOOKS_TOOLBAR_SLOT}
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        <PlaybooksPageBody>
          {isLibrary && (
            <ListGroup>
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle>
                    <PendingText
                      barClassName="w-28"
                      id="knowledge.playbooks.all"
                    />
                  </ListGroupTitle>
                  <ListGroupDescription>
                    <PendingText
                      barClassName="w-64"
                      id="knowledge.playbooks.allDescription"
                    />
                  </ListGroupDescription>
                </ListGroupHeading>
              </ListGroupHeader>
              <List>
                {PLAYBOOK_ROW_KEYS.map((key, index) => (
                  <ListItemSkeleton index={index} key={key} media />
                ))}
              </List>
            </ListGroup>
          )}
          {/* How many playbooks the library holds is not known yet, so the
              ready-made ones under them arrive with the page. */}
          {!isLibrary && (
            <ListGroup>
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle>
                    <PendingText
                      barClassName="w-44"
                      id="knowledge.playbooks.recommended"
                    />
                  </ListGroupTitle>
                  <ListGroupDescription>
                    <PendingText
                      barClassName="w-64"
                      id="knowledge.playbooks.recommendedDescription"
                    />
                  </ListGroupDescription>
                </ListGroupHeading>
              </ListGroupHeader>
              <List>
                {PLAYBOOK_STARTER_KEYS.map((key, index) => (
                  <ListItemSkeleton
                    index={index}
                    key={key}
                    media
                    trailing="text"
                  />
                ))}
              </List>
            </ListGroup>
          )}
        </PlaybooksPageBody>
      </div>
    </PlaybooksPageColumn>
  );
};
