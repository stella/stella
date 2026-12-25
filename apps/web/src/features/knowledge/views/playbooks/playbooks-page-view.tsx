import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import {
  AiActionIcon,
  ClipboardCheckIcon,
  ClipboardListIcon,
  Clock3Icon,
} from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { Loader } from "@stll/ui/loader";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import {
  COLLECTION_SEARCH_FIELD_CLASS,
  CollectionToolbarShell,
} from "@/components/collection-toolbar.pending";
import { Timestamp } from "@/components/timestamp";
import type {
  KnowledgeActions,
  KnowledgeSource,
} from "@/features/knowledge/views/knowledge-seam";
import { PlaybookStatusBadge } from "@/features/knowledge/views/playbooks/playbook-status-badge";
import {
  PLAYBOOK_STARTER_KEYS,
  PLAYBOOKS_TOOLBAR_SLOT,
  PlaybooksPageBody,
  PlaybooksPageColumn,
} from "@/features/knowledge/views/playbooks/playbooks-page-shape";
import type {
  KnowledgePlaybook,
  KnowledgePlaybookStarter,
  KnowledgeRecentPlaybook,
  PlaybooksSource,
} from "@/features/knowledge/views/playbooks/playbooks-seam";
import { useFormatter } from "@/i18n/formatting-context";

type PlaybooksPageViewProps = {
  source: KnowledgeSource<"playbooks">;
  actions: KnowledgeActions<"playbooks">;
  /** The create action at the toolbar's end, where the viewer may create. */
  create?: ReactNode;
  /** A note after the ready-made playbooks. */
  teaser?: ReactNode;
};

const RECENT_SKELETON_KEYS = ["recent-a", "recent-b", "recent-c"];

/** From this many playbooks on, the recently used ones save a search; in a
 *  shorter list they would only repeat rows already in view. */
const RECENT_FROM_COUNT = 10;

const matchingPlaybooks = <
  Playbook extends { name: string; description: string | null },
>(
  playbooks: readonly Playbook[],
  query: string,
) =>
  filterBySearchQuery({
    items: playbooks,
    query,
    fields: ({ name, description }) => [name, description ?? ""],
  });

/** The organization's own playbooks first, then the ready-made ones to start
 *  from; without a playbook yet, the ready-made ones are the page. */
export const PlaybooksPageView = ({
  source,
  actions,
  create = null,
  teaser,
}: PlaybooksPageViewProps) => {
  const t = useTranslations();
  const [query, setQuery] = useState("");
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const searchQuery = toSearchQuery(query);
  const searching = searchQuery !== "";
  const { recent, library, starters } = source;

  // A visitor's page has no library, only the ready-made playbooks.
  const playbooks =
    library === undefined ? [] : matchingPlaybooks(library.playbooks, query);
  const starterItems = matchingPlaybooks(starters.items, query);
  const showsRecent =
    !searching &&
    recent !== undefined &&
    library !== undefined &&
    library.playbooks.length >= RECENT_FROM_COUNT &&
    (recent.status === "loading" || recent.items.length > 0);
  const builder = searching ? undefined : actions.buildWithAi;
  // Ready-made playbooks still loading, or not readable, say so in place.
  const showsStarters =
    actions.startFrom !== undefined &&
    (starters.status !== "ready" ||
      starterItems.length > 0 ||
      builder !== undefined);

  return (
    <PlaybooksPageColumn>
      <CollectionToolbarShell
        create={create}
        search={
          <SearchField
            ref={searchFieldRef}
            aria-label={t("inspector.review.searchPlaybooks")}
            clearLabel={t("common.clearSearch")}
            groupClassName={COLLECTION_SEARCH_FIELD_CLASS}
            onValueChange={setQuery}
            placeholder={t("inspector.review.searchPlaybooks")}
            size="sm"
            value={query}
          />
        }
        slot={PLAYBOOKS_TOOLBAR_SLOT}
      />
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <PlaybooksPageBody>
          {showsRecent && (
            <ListGroup aria-labelledby="recent-playbooks-heading">
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle id="recent-playbooks-heading">
                    {t("knowledge.playbooks.recent")}
                  </ListGroupTitle>
                </ListGroupHeading>
              </ListGroupHeader>
              <List>
                {recent.status === "loading"
                  ? RECENT_SKELETON_KEYS.map((key, index) => (
                      <ListItemSkeleton index={index} key={key} media />
                    ))
                  : recent.items.map((playbook) => (
                      <RecentPlaybookRow
                        key={playbook.id}
                        onSelect={() => actions.open(playbook.id)}
                        playbook={playbook}
                      />
                    ))}
              </List>
            </ListGroup>
          )}

          {playbooks.length > 0 && (
            <ListGroup aria-labelledby="all-playbooks-heading">
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle id="all-playbooks-heading">
                    {t("knowledge.playbooks.all")}
                  </ListGroupTitle>
                  <ListGroupDescription>
                    {t("knowledge.playbooks.allDescription")}
                  </ListGroupDescription>
                </ListGroupHeading>
              </ListGroupHeader>
              <List>
                {playbooks.map((playbook) => (
                  <PlaybookRow
                    key={playbook.id}
                    check={actions.renderCheck?.(playbook)}
                    onSelect={() => actions.open(playbook.id)}
                    playbook={playbook}
                  />
                ))}
              </List>
            </ListGroup>
          )}

          {actions.startFrom && showsStarters && (
            <ListGroup aria-labelledby="recommended-playbooks-heading">
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle id="recommended-playbooks-heading">
                    {t("knowledge.playbooks.recommended")}
                  </ListGroupTitle>
                  <ListGroupDescription>
                    {t("knowledge.playbooks.recommendedDescription")}
                  </ListGroupDescription>
                </ListGroupHeading>
              </ListGroupHeader>
              <PlaybookStarters
                builder={builder}
                onStart={actions.startFrom}
                starters={{ ...starters, items: starterItems }}
              />
            </ListGroup>
          )}

          {playbooks.length === 0 && !showsStarters && (
            <CollectionEmpty
              elsewhere={null}
              filters={null}
              layout="page"
              noRecords={t("knowledge.playbooks.emptyDescription")}
              search={{
                field: searchFieldRef,
                onClear: () => setQuery(""),
                query: searchQuery,
              }}
            />
          )}

          {!searching && teaser}
        </PlaybooksPageBody>
      </ScrollArea>
    </PlaybooksPageColumn>
  );
};

type PlaybookStartersProps = {
  starters: PlaybooksSource["starters"];
  onStart: (starter: KnowledgePlaybookStarter) => void;
  builder: (() => void) | undefined;
};

const PlaybookStarters = ({
  starters,
  onStart,
  builder,
}: PlaybookStartersProps) => {
  const t = useTranslations();

  if (starters.status === "loading") {
    return (
      <List>
        {PLAYBOOK_STARTER_KEYS.map((key, index) => (
          <ListItemSkeleton index={index} key={key} media trailing="text" />
        ))}
      </List>
    );
  }

  if (starters.status === "error") {
    const { retry } = starters;
    return (
      <div className="flex flex-wrap items-center gap-3 px-1">
        <p className="text-muted-foreground text-sm">
          {t("knowledge.catalogue.unavailable")}
        </p>
        {retry && (
          <Button onClick={retry} size="sm" type="button" variant="outline">
            {t("common.retry")}
          </Button>
        )}
      </div>
    );
  }

  const anyPending = starters.pendingStarterId !== null;
  return (
    <List>
      {builder && (
        <ListItem
          render={
            <Button
              disabled={anyPending}
              disabledReason={t("knowledge.playbooks.creatingFromStarter")}
              onClick={builder}
              variant="plain"
            />
          }
        >
          <ListItemMedia>
            <AiActionIcon />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>
              {t("knowledge.playbooks.buildWithAi.title")}
            </ListItemTitle>
            <ListItemDescription>
              {t("knowledge.playbooks.buildWithAi.description")}
            </ListItemDescription>
          </ListItemContent>
        </ListItem>
      )}
      {starters.items.map((starter) => (
        <ListItem
          key={starter.starterId}
          render={
            <Button
              disabled={anyPending}
              disabledReason={t("knowledge.playbooks.creatingFromStarter")}
              onClick={() => onStart(starter)}
              variant="plain"
            />
          }
        >
          <ListItemMedia>
            <ClipboardListIcon />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>{starter.name}</ListItemTitle>
            <ListItemDescription>{starter.description}</ListItemDescription>
          </ListItemContent>
          <ListItemActions>
            {starters.pendingStarterId === starter.starterId ? (
              <Loader label={t("common.loading")} size="sm" />
            ) : (
              <span className="text-muted-foreground text-xs">
                {t("knowledge.playbooks.starters.checksCount", {
                  count: starter.positionCount,
                })}
              </span>
            )}
          </ListItemActions>
        </ListItem>
      ))}
    </List>
  );
};

const RecentPlaybookRow = ({
  playbook,
  onSelect,
}: {
  playbook: KnowledgeRecentPlaybook;
  onSelect: () => void;
}) => {
  const t = useTranslations();
  return (
    <ListItem render={<Button onClick={onSelect} variant="plain" />}>
      <ListItemMedia>
        <Clock3Icon />
      </ListItemMedia>
      <ListItemContent>
        <ListItemTitle>{playbook.name}</ListItemTitle>
        <ListItemDescription>
          <Timestamp
            renderLabel={(date) => t("knowledge.playbooks.lastUsed", { date })}
            value={playbook.lastUsedAt}
          />
        </ListItemDescription>
      </ListItemContent>
      <PlaybookStatusBadge status={playbook.status} />
    </ListItem>
  );
};

/** The description, or when there is none, the last edit the source knows. */
const PlaybookRowDetail = ({ playbook }: { playbook: KnowledgePlaybook }) => {
  const t = useTranslations();
  const format = useFormatter();

  if (playbook.description !== null) {
    return playbook.description;
  }
  if (playbook.updatedAt === undefined) {
    return null;
  }
  return t("knowledge.playbooks.updatedAt", {
    date: format.dateTime(new Date(playbook.updatedAt), {
      dateStyle: "medium",
    }),
  });
};

const PlaybookRow = ({
  playbook,
  check,
  onSelect,
}: {
  playbook: KnowledgePlaybook;
  check: ReactNode;
  onSelect: () => void;
}) => {
  const nameId = useId();
  return (
    // The name is the button and its hit area covers the row; what else the
    // row offers sits above that area, never inside the button.
    <ListItem
      aria-labelledby={nameId}
      className="relative"
      role="group"
      surface="pressable"
    >
      <ListItemMedia>
        <ClipboardCheckIcon />
      </ListItemMedia>
      <ListItemContent>
        <Button
          className="static min-w-0 justify-start after:absolute after:inset-0"
          onClick={onSelect}
          variant="plain"
        >
          <ListItemTitle id={nameId}>{playbook.name}</ListItemTitle>
        </Button>
        <ListItemDescription>
          <PlaybookRowDetail playbook={playbook} />
        </ListItemDescription>
      </ListItemContent>
      <ListItemActions className="relative z-10">
        <PlaybookStatusBadge status={playbook.status} />
        {check}
      </ListItemActions>
    </ListItem>
  );
};
