import type { ReactElement, ReactNode } from "react";

import { useMatch } from "@tanstack/react-router";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import type { AppFrameScope } from "@/routes/-app-frame-scope";

/** The main landmark where no frame stands around the page. */
export const PageMain = ({ children }: { children: ReactNode }) => (
  <main className="flex min-h-0 w-full flex-1 flex-col">{children}</main>
);

/**
 * What a route shows in place of its page: its loading view or its failure.
 * The route that names a frame of its own (`none`, `shell`) has not drawn it
 * then, so the landmark is drawn here. Everywhere else a frame stands around
 * the route and has one.
 */
export const InPlaceOfPage = ({
  children,
  unframed,
}: {
  children: ReactElement;
  /** The frames that are not drawn around what the route shows instead. */
  unframed: readonly AppFrameScope[];
}) => {
  const scope = useMatch({
    strict: false,
    select: ({ staticData }) => staticData.appFrame,
    shouldThrow: false,
  });
  return scope !== undefined && unframed.includes(scope) ? (
    <PageMain>{children}</PageMain>
  ) : (
    children
  );
};

/** A page of its own draws its landmark while it loads, a shell does not. */
export const UNFRAMED_WHILE_LOADING = [APP_FRAME_SCOPE.shell] as const;
export const UNFRAMED_AFTER_FAILURE = [
  APP_FRAME_SCOPE.none,
  APP_FRAME_SCOPE.shell,
] as const;
