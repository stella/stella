import type { ReactNode } from "react";

import { ButtonFace, SearchFieldFace, TabsFace } from "@stll/ui/control-face";
import { GlobeIcon, TagsIcon } from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitlePending,
  ListItemSkeleton,
} from "@stll/ui/list-shell";
import { InlineSkeleton } from "@stll/ui/skeleton";

import {
  CollectionCreateContent,
  CollectionMenuTriggerContent,
  CollectionToolbarRow,
} from "@/components/collection-toolbar.pending";
import { PendingText } from "@/components/pending-text";
import {
  TOOLS_CATALOGUE_KIND_LABEL_KEYS,
  TOOLS_CATALOGUE_KINDS,
} from "@/features/knowledge/views/tools/tools-catalogue-kinds.logic";

/*
 * The Tools page's shape (./tools-catalogue-view.tsx): the collection toolbar
 * row Matters and the Library open with, over the list in its own scroll. The
 * organization's page, the published list and their loading views all draw it.
 */

/** The Tools page's toolbar row, for both phases. */
export const TOOLS_TOOLBAR_SLOT = "tools-toolbar";

/** The page's column: the toolbar row, then the list that scrolls. */
export const ToolsCataloguePageColumn = ({
  children,
}: {
  children: ReactNode;
}) => (
  <div className="flex min-h-0 flex-1 flex-col">
    {/* The bar above names the page, so its heading is only spoken. */}
    <h1 className="sr-only">
      <PendingText barClassName="w-16" id="knowledge.sections.tools.title" />
    </h1>
    {children}
  </div>
);

/** The groups' stack inside the scroll, in both phases. */
export const ToolsCatalogueBody = ({ children }: { children: ReactNode }) => (
  <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-6">
    {children}
  </div>
);

/** A kind's label and how many tools it holds (formatted by the caller). */
export const ToolsKindLabel = ({
  label,
  quietLabel,
}: {
  label: ReactNode;
  quietLabel: ReactNode;
}) => (
  <span className="flex items-center gap-1.5">
    {label}
    {/* Two digits' room, so the strip holds its width while a search changes
        the counts under the cursor. */}
    <span className="text-muted-foreground min-w-4 text-start text-xs font-normal tabular-nums">
      {quietLabel}
    </span>
  </span>
);

/** The practice-area filter's trigger: its name where the row has room, and
 *  how many areas are chosen (formatted by the caller). */
export const PracticeAreaSummary = ({
  chosen,
  label,
}: {
  chosen: ReactNode;
  label: ReactNode;
}) => (
  <>
    <span className="hidden sm:inline">{label}</span>
    {chosen}
  </>
);

const PENDING_ROWS = 6;

/** The page while its list loads: the toolbar row drawn for real, and rows
 *  shimmering in. The add action is there where the visitor may add tools. */
export const ToolsCataloguePending = ({
  addAction = null,
}: {
  addAction?: "addCustom" | "addSkill" | null | undefined;
}) => {
  const tabs = TOOLS_CATALOGUE_KINDS.map((kind) => ({
    key: kind,
    label: (
      <ToolsKindLabel
        label={
          <PendingText
            barClassName="w-10"
            id={TOOLS_CATALOGUE_KIND_LABEL_KEYS[kind]}
          />
        }
        quietLabel={null}
      />
    ),
  }));
  // The loading tabs are a face already, so the measure reads them as drawn.
  const tabsFace = <TabsFace activeIndex={0} size="sm" tabs={tabs} />;
  return (
    <>
      <CollectionToolbarRow
        create={
          addAction !== null && (
            <ButtonFace
              size="xs"
              variant={addAction === "addCustom" ? "default" : "ghost"}
            >
              <CollectionCreateContent
                label={
                  <PendingText
                    barClassName="w-16"
                    id={
                      addAction === "addCustom"
                        ? "catalogue.addCustom"
                        : "publicTools.addSkill"
                    }
                  />
                }
              />
            </ButtonFace>
          )
        }
        menu={
          <ButtonFace size="xs" variant="ghost">
            <CollectionMenuTriggerContent label={tabs.at(0)?.label} />
          </ButtonFace>
        }
        search={
          <SearchFieldFace
            // COLLECTION_SEARCH_FIELD_CLASS, inline so the design lint reads it.
            className="min-w-0 flex-1 sm:w-64 sm:max-w-[40%] sm:flex-none"
            size="sm"
          >
            <PendingText
              barClassName="w-28"
              id="onboarding.catalogueSearchPlaceholder"
            />
          </SearchFieldFace>
        }
        slot={TOOLS_TOOLBAR_SLOT}
        tabs={tabsFace}
        tabsMeasure={tabsFace}
        view={
          <>
            <ButtonFace size="xs" variant="ghost">
              <TagsIcon />
              <CollectionMenuTriggerContent
                label={
                  <PracticeAreaSummary
                    chosen={null}
                    label={
                      <PendingText
                        barClassName="w-20"
                        id="publicTools.practiceArea"
                      />
                    }
                  />
                }
              />
            </ButtonFace>
            <ButtonFace size="xs" variant="ghost">
              <GlobeIcon />
              <CollectionMenuTriggerContent
                label={<InlineSkeleton className="h-3 w-8" />}
              />
            </ButtonFace>
          </>
        }
      />
      <div aria-hidden="true" className="min-h-0 flex-1 overflow-hidden">
        <ToolsCatalogueBody>
          <ListGroup>
            <ListGroupHeader>
              <ListGroupHeading>
                <ListGroupTitlePending />
                <ListGroupDescription>
                  <InlineSkeleton className="h-3 w-64" />
                </ListGroupDescription>
              </ListGroupHeading>
            </ListGroupHeader>
            <List>
              {Array.from({ length: PENDING_ROWS }, (_, index) => (
                <ListItemSkeleton index={index} key={index} media />
              ))}
            </List>
          </ListGroup>
        </ToolsCatalogueBody>
      </div>
    </>
  );
};
