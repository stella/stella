import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import {
  USER_FILE_DELIVERY,
  userFileLinkSchema,
} from "@stll/api-contract/user-file-url";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";

/**
 * Which of a chat file's renditions the phone asks for: the file itself, or
 * the preview the server made of it when it was stored.
 */
export const USER_FILE_RENDITION = {
  content: "content",
  thumbnail: "thumbnail",
} as const;

type UserFileRendition =
  (typeof USER_FILE_RENDITION)[keyof typeof USER_FILE_RENDITION];

/**
 * A link is dropped this long before storage stops honouring it, so an image
 * asked for just before then still has time to load.
 */
const LINK_MARGIN_MS = 60_000;

/**
 * The longest a link is kept, timed on the phone's own clock from when it
 * arrived: well inside storage's 15-minute signing window, so a phone clock
 * behind the server's cannot keep a link that has already run out.
 */
const LINK_LOCAL_LIFETIME_MS = 10 * 60_000;

/**
 * The short-lived storage links of a thread's files, asked for once each and
 * kept until shortly before they stop working, so a thread scrolled back and
 * forth asks again only for links that have run out. The token signs only
 * the request to the API: the route answers the link as JSON rather than
 * redirecting, so the token never follows a redirect to storage, and the
 * link itself is what an image or a download loads.
 */
export type UserFileLinks = {
  readonly link: (file: UserFileLinkKey) => Promise<Result<string, ApiError>>;
  /** Drops a kept link that failed to load, so the next look asks again. */
  readonly forget: (file: UserFileLinkKey) => void;
};

type UserFileLinkKey = {
  readonly fileId: string;
  readonly rendition: UserFileRendition;
};

const linkKey = ({ fileId, rendition }: UserFileLinkKey) =>
  `${rendition}/${fileId}`;

export const createUserFileLinks = ({
  fetch,
  now,
  source,
}: {
  readonly fetch: Fetch;
  /** Epoch milliseconds, read when a kept link is weighed. */
  readonly now: () => number;
  readonly source: AccessTokenSource;
}): UserFileLinks => {
  const kept = new Map<
    string,
    { readonly url: string; readonly usableUntil: number }
  >();
  // One request per link at a time, however many screens ask for it at once.
  const asking = new Map<string, Promise<Result<string, ApiError>>>();
  const ask = async (
    key: string,
    { fileId, rendition }: { fileId: string; rendition: UserFileRendition },
  ): Promise<Result<string, ApiError>> => {
    const answered = await requestApi({
      fetch,
      path: `/v1/user-files/${encodeURIComponent(fileId)}/${rendition}?delivery=${USER_FILE_DELIVERY.link}`,
      schema: userFileLinkSchema,
      source,
    });
    if (Result.isOk(answered)) {
      kept.set(key, {
        url: answered.value.url,
        usableUntil: Math.min(
          Temporal.Instant.from(answered.value.expiresAt).epochMilliseconds -
            LINK_MARGIN_MS,
          now() + LINK_LOCAL_LIFETIME_MS,
        ),
      });
    }
    return answered.map(({ url }) => url);
  };
  return {
    forget: (file) => {
      kept.delete(linkKey(file));
    },
    link: async (file) => {
      const key = linkKey(file);
      const had = kept.get(key);
      if (had !== undefined && had.usableUntil > now()) {
        return Result.ok(had.url);
      }
      const pending = asking.get(key);
      if (pending !== undefined) {
        return await pending;
      }
      const request = ask(key, file).finally(() => {
        asking.delete(key);
      });
      asking.set(key, request);
      return await request;
    },
  };
};
