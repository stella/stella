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
 * Whether the frame drawn around the routes has the main landmark: the app
 * frame, or the shell a layout draws itself. The frame follows the page, so a
 * layout may name one frame and stand in another: a page of its own inside the
 * sign-in layout takes the sign-in frame away.
 */
export const FrameHasMainContext = createContext(false);

/**
 * The page's notice, for what stands in place of a shell that would have drawn
 * it. The app frame hands it down: loading views use this module, and the
 * notice's own code is too heavy for them.
 */
export const ShellNoticeContext = createContext<ReactNode>(null);

/** Who draws the main landmark of a scope: a frame, which says so above, or the
 *  page itself. */
const MAIN_DRAWN_BY = {
  auth: "frame",
  knowledge: "frame",
  member: "frame",
  none: "page",
  published: "frame",
  shell: "frame",
} as const satisfies Record<AppFrameScope, "frame" | "page">;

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
      // A page's own component stays around what is missing inside it. A shell
      // does too, unless a guard below it answered before it was drawn.
      return MAIN_DRAWN_BY[scope] === "frame" && !frameHasMain;
    default: {
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
    }
  }
};

/**
 * What a route shows in place of its page, with the main landmark where
 * nothing around it has one. In place of a whole shell it shows the page's
 * notice too, which the shell would have drawn.
 */
export const InPlaceOfPage = ({
  children,
  state,
}: {
  children: ReactElement;
  state: InPlaceState;
}) => {
  const frameHasMain = use(FrameHasMainContext);
  const shellNotice = use(ShellNoticeContext);
  const scope = useMatch({
    strict: false,
    select: ({ staticData }) => staticData.appFrame,
    shouldThrow: false,
  });
  if (!lacksMain(scope, state, frameHasMain)) {
    return children;
  }
  return (
    <>
      {scope === APP_FRAME_SCOPE.shell && shellNotice}
      <PageMain>{children}</PageMain>
    </>
  );
};
