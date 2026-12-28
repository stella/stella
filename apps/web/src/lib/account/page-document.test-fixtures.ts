import type { setPageHost } from "@/lib/account/page-document";

type PageHost = NonNullable<Parameters<typeof setPageHost>[0]>;

/** The tab a tested page runs in: nothing typed, no sign-in step on screen,
 *  and no session read of its own. A test names what matters to it. */
export const testPageHost = (host: Partial<PageHost> = {}): PageHost => ({
  readSession: async () => await Promise.resolve(),
  authFlowStep: () => null,
  openDocument: async () => await Promise.resolve(),
  isTypedTextHeld: () => false,
  ...host,
});
