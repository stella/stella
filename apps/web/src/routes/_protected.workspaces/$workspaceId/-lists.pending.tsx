import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { ChevronDownIcon, ListChecksIcon, PlusIcon } from "@stll/ui/icons";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";
import { ScrollArea } from "@stll/ui/scroll-area";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

type ListsShellProps = {
  busy?: boolean;
  children: ReactNode;
  createList: ReactNode;
  lists: ReactNode;
  /** The same lists as a menu, where a side column would leave no room. */
  switcher: ReactNode;
};

/** The page before its first list: no side column, the page asks its name. */
export const FirstListShell = ({ children }: { children: ReactNode }) => (
  <main className="bg-background flex h-full min-h-0 flex-col">
    <h1 className="sr-only">
      <PendingText id="folio.listsGroup" />
    </h1>
    <ScrollArea axis="vertical" className="flex-1">
      {children}
    </ScrollArea>
  </main>
);

export const ListsShell = ({
  busy,
  children,
  createList,
  lists,
  switcher,
}: ListsShellProps) => (
  <main aria-busy={busy} className="bg-background @container h-full min-h-0">
    <h1 className="sr-only">
      <PendingText id="folio.listsGroup" />
    </h1>
    <div className="flex h-full min-h-0 flex-col @3xl:flex-row">
      <div className="border-b px-4 py-2 @3xl:hidden">{switcher}</div>
      <aside className="hidden w-64 shrink-0 flex-col border-e @3xl:flex">
        <header className="flex items-center gap-2 border-b px-4 py-3 text-sm font-semibold">
          <ListsLabel />
        </header>
        <ScrollArea axis="vertical" className="flex-1">
          <div className="flex flex-col gap-1 p-2">
            {lists}
            {createList}
          </div>
        </ScrollArea>
      </aside>
      <section className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {children}
      </section>
    </div>
  </main>
);

export const ListsLabel = () => (
  <>
    <ListChecksIcon className="size-4" />
    <PendingText barClassName="w-12" id="folio.listsGroup" />
  </>
);

type ListDetailShellProps = {
  busy?: boolean;
  children: ReactNode;
  heading: ReactNode;
  /** The proof of the entry on view, under the list. */
  panel?: ReactNode;
  tools: ReactNode;
};

export const ListDetailShell = ({
  busy,
  children,
  heading,
  panel,
  tools,
}: ListDetailShellProps) => (
  <div aria-busy={busy} className="flex h-full min-h-0 flex-col">
    <ScrollArea axis="vertical" className="flex-1">
      <div className="@container/list mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8">
        <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1">{heading}</div>
          <div className="flex flex-wrap items-center gap-2">{tools}</div>
        </header>
        {children}
      </div>
    </ScrollArea>
    {panel}
  </div>
);

const SKELETON_ROWS = ["a", "b", "c", "d", "e", "f"];

export const ListEntriesPending = () => (
  <List>
    {SKELETON_ROWS.map((key, index) => (
      <ListItemSkeleton index={index} key={key} media trailing="text" />
    ))}
  </List>
);

const ListSidebarRowPending = () => (
  <ButtonFace className="w-full justify-start" size="default" variant="ghost">
    <FaceLabelPending className="w-28" />
  </ButtonFace>
);

export const ListDetailPending = () => (
  <ListDetailShell
    busy
    heading={
      <>
        <Heading className="min-w-0" level={2} variant="title">
          <FaceLabelPending className="w-40" />
        </Heading>
        <p className="text-sm">
          <FaceLabelPending className="w-32" />
        </p>
      </>
    }
    tools={
      <ButtonFace size="default" variant="outline">
        <PlusIcon />
        <PendingText barClassName="w-16" id="workspaces.lists.addEntry" />
      </ButtonFace>
    }
  >
    <ListEntriesPending />
  </ListDetailShell>
);

export const ListsPending = framePendingView(() => (
  <ListsShell
    busy
    createList={
      <ButtonFace
        className="w-full justify-start"
        size="default"
        variant="ghost"
      >
        <PlusIcon />
        <PendingText barClassName="w-14" id="workspaces.lists.newList" />
      </ButtonFace>
    }
    lists={SKELETON_ROWS.map((key) => (
      <ListSidebarRowPending key={key} />
    ))}
    switcher={
      <ButtonFace size="default" variant="ghost">
        <ListsLabel />
        <ChevronDownIcon />
      </ButtonFace>
    }
  >
    <ListDetailPending />
  </ListsShell>
));
