import type { ReactNode } from "react";

import { LibraryBigIcon, MessageSquareIcon, SearchIcon } from "../icons";
import { cn } from "../lib/utils";
import { MattersNavIcon } from "./matter-icon";
import { StellaWordmarkLatin } from "./stella-wordmark";

const NAVIGATION = [
  { icon: SearchIcon, id: "search" },
  { icon: MessageSquareIcon, id: "chat" },
  { icon: MattersNavIcon, id: "matters" },
  { icon: LibraryBigIcon, id: "library" },
] as const;

type SidebarPreviewItem = (typeof NAVIGATION)[number]["id"];

type SidebarPreviewFrameProps = {
  /** The highlighted entry. */
  active: "chat" | "matters";
  /** What setup adds below the matters. */
  children?: ReactNode;
  /** Each entry's name, in the app's language. */
  labels: Readonly<Record<SidebarPreviewItem, ReactNode>>;
  /** The matters listed; `null` draws the slot one will take. */
  matters: ReactNode;
  mattersHeading: ReactNode;
  organization: ReactNode;
  searchHint?: ReactNode;
  wordmark?: ReactNode;
};

/** The web app's sidebar in small, as the setup of every app shows it. */
export const SidebarPreviewFrame = ({
  active,
  children,
  labels,
  matters,
  mattersHeading,
  organization,
  searchHint,
  wordmark,
}: SidebarPreviewFrameProps) => (
  <div
    className="bg-background w-85 max-w-full overflow-hidden rounded-xl shadow-lg"
    data-slot="sidebar-preview"
  >
    <div className="border-b px-4 py-3">
      {wordmark ?? <StellaWordmarkLatin className="h-4 w-auto" />}
    </div>
    <div className="border-b px-4 py-2.5">{organization}</div>
    <div className="flex flex-col gap-0.5 px-3 py-3">
      {NAVIGATION.map(({ icon: Icon, id }) => (
        <div
          className={cn(
            "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
            id === active
              ? "bg-accent text-foreground font-medium"
              : "text-muted-foreground",
          )}
          key={id}
        >
          <Icon className="size-4" />
          {labels[id]}
          {id === "search" && searchHint}
        </div>
      ))}
    </div>
    <div className="px-3 py-2">
      <div className="text-muted-foreground text-2xs px-2 pb-1.5 font-medium tracking-wide uppercase">
        {mattersHeading}
      </div>
      {matters ?? (
        <div className="flex items-center gap-2 rounded-md px-2 py-1.5">
          <div className="bg-muted size-3.5 rounded-sm" />
          <div className="bg-muted h-3 w-24 rounded-sm" />
        </div>
      )}
    </div>
    {children}
  </div>
);
