import { createContext, use } from "react";
import type { ReactElement, ReactNode } from "react";

import { useMatch } from "@tanstack/react-router";
import { panic } from "better-result";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import type { AppFrameScope } from "@/routes/-app-frame-scope";

/** Whether nothing stands around the page, so no logo is in sight either. */
export const StandsAloneContext = createContext(false);

/** The main landmark where no frame stands around the page. */
export const PageMain = ({ children }: { children: ReactNode }) => (
  <StandsAloneContext.Provider value>
    <main className="flex min-h-0 w-full flex-1 flex-col">{children}</main>
  </StandsAloneContext.Provider>
);

/**
 * Whether the app frame drawn around the routes has the main landmark. The
 * frame follows the page, so a layout may name one frame and stand in another:
 * a page of its own inside the sign-in layout takes the sign-in frame away.
 */
export const FrameHasMainContext = createContext(false);

/** Who draws the main landmark of a scope: the app frame, or the route's own
 *  component (a page of its own, a layout's shell). */
const MAIN_DRAWN_BY = {
  auth: "frame",
  knowledge: "frame",
  member: "frame",
  none: "route",
  published: "frame",
  shell: "route",
} as const satisfies Record<AppFrameScope, "frame" | "route">;

type InPlaceState = "failed" | "loading" | "missing";

const lacksMain = (
  scope: AppFrameScope | undefined,
  state: InPlaceState,
  frameHasMain: boolean,
): boolean => {
  // A route that names no frame stands inside one, or inside a layout.
  if (scope === undefined) {
    return false;
  }
  switch (state) {
    case "loading":
      // A page of its own draws its landmark while it loads, a shell does not.
      return scope === APP_FRAME_SCOPE.shell;
    case "failed":
      return !frameHasMain;
    case "missing":
      // The route's own component stays around what is missing inside it.
      return MAIN_DRAWN_BY[scope] === "frame" && !frameHasMain;
    default: {
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
    }
  }
};

/**
 * What a route shows in place of its page, with the main landmark where
 * nothing around it has one.
 */
export const InPlaceOfPage = ({
  children,
  state,
}: {
  children: ReactElement;
  state: InPlaceState;
}) => {
  const frameHasMain = use(FrameHasMainContext);
  const scope = useMatch({
    strict: false,
    select: ({ staticData }) => staticData.appFrame,
    shouldThrow: false,
  });
  return lacksMain(scope, state, frameHasMain) ? (
    <PageMain>{children}</PageMain>
  ) : (
    children
  );
};
