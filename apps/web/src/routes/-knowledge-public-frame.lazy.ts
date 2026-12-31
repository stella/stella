import { lazyRouteComponent } from "@tanstack/react-router";
import type { StaticDataRouteOption } from "@tanstack/react-router";

import { detached } from "@/lib/detached";
import {
  APP_FRAME_SCOPE,
  matchedAppFrameScope,
} from "@/routes/-app-frame-scope";

// Visitors without an account see this shell on every Knowledge page, and a
// member on the published page they opened first. The server links its chunk
// from a published page's head (`boot/chain-preloads.ts`).
export const LazyKnowledgePublicFrame = lazyRouteComponent(
  async () => await import("@/routes/-knowledge-public-frame"),
  "KnowledgePublicFrame",
);

const loadKnowledgePublicFrame = async () => {
  // Absent once the shell has loaded.
  await LazyKnowledgePublicFrame.preload?.();
};

/**
 * Loads the shell the server rendered a published page in, before that page
 * hydrates: hydrated without it, the page would take no click until the
 * shell's chunk arrived.
 */
export const loadHydratingFrame = async (
  routes: readonly { options: { staticData?: StaticDataRouteOption } }[],
) => {
  const scope = matchedAppFrameScope(
    routes.map(({ options }) => ({ staticData: options.staticData ?? {} })),
  );
  if (scope === APP_FRAME_SCOPE.published) {
    await loadKnowledgePublicFrame();
  }
};

// Loaded with the server, whose first published page then has its shell in
// place too, not streamed behind the loading view.
if (import.meta.env.SSR) {
  detached(loadKnowledgePublicFrame(), "knowledge-public-frame.server-preload");
}
