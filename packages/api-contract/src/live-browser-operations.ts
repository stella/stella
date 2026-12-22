import { compileBrowserResponses } from "./browser-response";
import type { liveBrowserRoutes } from "./browser-routes";
import { readContact } from "./read-contact";

// The browser validator and the declaration printer must change together.
export const liveBrowserOperations = Object.values({
  readContact,
} satisfies typeof liveBrowserRoutes);
export const liveBrowserResponseContract = compileBrowserResponses(
  liveBrowserOperations,
  undefined,
);
