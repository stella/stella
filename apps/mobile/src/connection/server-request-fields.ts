import type { AnnouncedRequestField } from "@stll/api-contract/announced-request-fields";

import { fetchAnnouncedRequestFields } from "./capabilities";
import type { AnnouncedRequestFieldsOutcome } from "./capabilities";
import type { Fetch } from "./http";

export type ServerRequestFields = {
  /**
   * Whether the server said it takes `field`. No while its answer is not read
   * yet, could not be read or names no fields: every server takes a request
   * without the field, and an older one refuses it with the field.
   */
  readonly takes: (field: AnnouncedRequestField) => boolean;
  /** Whether the server's answer was read and does not name `field`. */
  readonly lacks: (field: AnnouncedRequestField) => boolean;
  /** Reads what the server takes, again whenever it may have changed. */
  readonly read: () => Promise<void>;
};

type Announcement =
  { readonly status: "unread" } | AnnouncedRequestFieldsOutcome;

/** What one server takes, held in memory only: a server changes under the app. */
export const createServerRequestFields = ({
  fetch,
  serverUrl,
}: {
  readonly fetch: Fetch;
  readonly serverUrl: string;
}): ServerRequestFields => {
  let announcement: Announcement = { status: "unread" };
  let latestRead = 0;
  return {
    takes: (field) =>
      announcement.status === "loaded" && announcement.fields.has(field),
    lacks: (field) =>
      announcement.status === "loaded" && !announcement.fields.has(field),
    read: async () => {
      latestRead += 1;
      const thisRead = latestRead;
      const outcome = await fetchAnnouncedRequestFields({ fetch, serverUrl });
      // A slower, earlier read must not replace a later one's answer.
      if (thisRead === latestRead) {
        announcement = outcome;
      }
    },
  };
};
