import { useState } from "react";

import {
  type QueryClient,
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import * as v from "valibot";

import {
  LINK_DELIVERY,
  storageLinkSchema,
} from "@stll/api-contract/storage-link";
import { userFileIdFromUrl } from "@stll/api-contract/user-file-url";
import { Temporal } from "@stll/time";
import { useKeyedState } from "@stll/ui/effects";
import { useIntersecting } from "@stll/ui/effects-dom";

import { api } from "@/lib/api";
import { browserApiOrigin } from "@/lib/api-origins";
import type { BrowserApiOrigin } from "@/lib/api-origins";
import { apiUrl } from "@/lib/api-url";
import { unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/** Which of a chat file's renditions: the file, or the preview made of it. */
export const USER_FILE_RENDITION = {
  content: "content",
  thumbnail: "thumbnail",
} as const;

type UserFileRendition =
  (typeof USER_FILE_RENDITION)[keyof typeof USER_FILE_RENDITION];

/**
 * Stored bytes the API serves behind the session cookie by a redirect to a
 * short-lived storage link, and answers as that link on `?delivery=link`.
 */
export type ApiFile =
  | { type: "user_file"; fileId: string; rendition: UserFileRendition }
  | { type: "matter_file_thumbnail"; workspaceId: string; fieldId: string };

/**
 * The API URL of a file. It carries the session cookie only on a top-level
 * navigation (a link the user opens) or from a page on the API's own origin;
 * an element on another origin loads it through `useMediaSource`.
 */
export const apiFileUrl = (file: ApiFile): string => {
  switch (file.type) {
    case "user_file":
      return apiUrl(
        `/user-files/${encodeURIComponent(file.fileId)}/${file.rendition}`,
      );
    case "matter_file_thumbnail":
      return apiUrl(
        `/files/${encodeURIComponent(file.workspaceId)}/thumbnail/${encodeURIComponent(file.fieldId)}`,
      );
    default:
      file satisfies never;
      return panic("Unhandled API file");
  }
};

/** The chat file a `stella://file::` URL names, or null for any other URL. */
export const userFileOf = (
  url: string,
  rendition: UserFileRendition,
): ApiFile | null => {
  const fileId = userFileIdFromUrl(url);
  return fileId === null ? null : { type: "user_file", fileId, rendition };
};

/**
 * A URL an element loads as it is. Its private field makes the type nominal,
 * so a `{ type: "url" }` source is built only by `urlMediaSource`, where the
 * `no-api-media-url` lint checks what it is given.
 */
class MediaUrl {
  readonly #href: string;
  constructor(href: string) {
    this.#href = href;
  }
  get href(): string {
    return this.#href;
  }
}

/** Where an image, audio or video element loads from. */
export type MediaSource =
  | { type: "api_file"; file: ApiFile }
  /** A `data:` or `blob:` URL the page holds, or a public URL. */
  | { type: "url"; url: MediaUrl };

/** A source the element loads from `url` as it is: never an API URL, which
 * loads as `{ type: "api_file" }` through its storage link. */
export const urlMediaSource = (url: string): MediaSource => ({
  type: "url",
  url: new MediaUrl(url),
});

type MediaLoad =
  { type: "direct"; url: string } | { type: "storage_link"; file: ApiFile };

/**
 * How an element loads a source. An element's own request is a no-cors
 * request, which the page's `credentialless` embedder policy sends without
 * cookies to another origin: an API on another origin than the page would
 * refuse it. There the element loads the storage link the API answers to a
 * credentialed request instead. On the page's own origin the cookie travels
 * and the element loads the API URL itself, with no extra request.
 */
export const mediaLoadFor = (
  source: MediaSource,
  origin: BrowserApiOrigin,
): MediaLoad => {
  switch (source.type) {
    case "url":
      return { type: "direct", url: source.url.href };
    case "api_file":
      switch (origin) {
        case "same-origin":
          return { type: "direct", url: apiFileUrl(source.file) };
        case "cross-origin":
          return { type: "storage_link", file: source.file };
        default:
          origin satisfies never;
          return panic("Unhandled browser API origin");
      }
    default:
      source satisfies never;
      return panic("Unhandled media source");
  }
};

/**
 * Whether `source` loads through a storage link on this deployment. Only such
 * a source is asked for lazily, so only its element needs one stable box to
 * watch; an element that loads the API URL itself is drawn as it always was.
 */
export const loadsThroughStorageLink = (
  source: MediaSource | undefined,
): boolean =>
  source !== undefined &&
  mediaLoadFor(source, browserApiOrigin()).type === "storage_link";

/**
 * A link is reused until this long before storage stops honouring it, so an
 * element given it just before then still has time to load.
 */
const LINK_MARGIN_MS = 60_000;

/**
 * The longest a link is reused, timed on this device's clock from when it
 * arrived: well inside storage's 15-minute signing window, so a clock behind
 * the server's cannot keep reusing a link that has already run out.
 */
const LINK_LOCAL_LIFETIME_MS = 10 * 60_000;

/** How long a link that arrived at `receivedAt` (epoch ms) may be reused. */
export const storageLinkFreshMs = ({
  expiresAt,
  receivedAt,
}: {
  expiresAt: string;
  receivedAt: number;
}): number =>
  Math.max(
    0,
    Math.min(
      Temporal.Instant.from(expiresAt).epochMilliseconds -
        LINK_MARGIN_MS -
        receivedAt,
      LINK_LOCAL_LIFETIME_MS,
    ),
  );

const requestStorageLink = async (file: ApiFile, signal: AbortSignal) => {
  const query = { delivery: LINK_DELIVERY.link };
  switch (file.type) {
    case "user_file": {
      const route = api["user-files"]({
        fileId: toSafeId<"userFile">(file.fileId),
      });
      switch (file.rendition) {
        case USER_FILE_RENDITION.content:
          return unwrapApiResponse(
            await route.content.get({ query, fetch: { signal } }),
          );
        case USER_FILE_RENDITION.thumbnail:
          return unwrapApiResponse(
            await route.thumbnail.get({ query, fetch: { signal } }),
          );
        default:
          file.rendition satisfies never;
          return panic("Unhandled user file rendition");
      }
    }
    case "matter_file_thumbnail":
      return unwrapApiResponse(
        await api
          .files({ workspaceId: toSafeId<"workspace">(file.workspaceId) })
          .thumbnail({ fieldId: toSafeId<"field">(file.fieldId) })
          .get({ query, fetch: { signal } }),
      );
    default:
      file satisfies never;
      return panic("Unhandled API file");
  }
};

/** The links of one file share a prefix; each generation is one entry. */
const storageLinkKeys = {
  file: (fileUrl: string | null) => ["storage-link", fileUrl] as const,
  link: (fileUrl: string | null, generation: number) =>
    [...storageLinkKeys.file(fileUrl), generation] as const,
};

/** The generation `storageLinkKeys.link` put last, or null for another key. */
const generationOfKey = (queryKey: readonly unknown[]): number | null => {
  const generation = queryKey.at(-1);
  return typeof generation === "number" ? generation : null;
};

/** A link as the cache holds it. */
const heldLinkSchema = v.object({ url: v.string(), freshMs: v.number() });

/**
 * A file's storage link, held only while an element shows it: each new
 * element asks the API, which checks access again, so no write needs to
 * reach a link nobody holds. Elements showing the file together share one
 * link, and nothing refetches it on focus or reconnect.
 *
 * A link is one generation of the file's links, and never changes once it
 * arrives: an element keeps the generation it started with (a playing
 * medium is never swapped under it) until that link fails, and an element
 * mounting once a link is past its reuse window starts a new generation.
 *
 * The link goes on the tick after its last element unmounts. A virtualised
 * list that scrolls a row out and back asks again, as a redirect through the
 * API URL would. Read it only through these options: a reader with a longer
 * `gcTime` would keep it after its elements are gone.
 */
export const storageLinkOptions = ({
  file,
  generation,
  now,
}: {
  file: ApiFile | undefined;
  /** Which of the file's links (`linkGeneration`). */
  generation: number;
  /** Epoch milliseconds, read when a link arrives. */
  now: () => number;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: storageLinkKeys.link(
        file === undefined ? null : apiFileUrl(file),
        generation,
      ),
      queryFn:
        file === undefined
          ? skipToken
          : async ({ signal }) => {
              const link = v.parse(
                storageLinkSchema,
                await requestStorageLink(file, signal),
              );
              return {
                url: link.url,
                freshMs: storageLinkFreshMs({
                  expiresAt: link.expiresAt,
                  receivedAt: now(),
                }),
              };
            },
      // A generation is asked for once and never refetched in place, not
      // even for an element switching to it: `linkGeneration` judges reuse,
      // and a new link is a new generation.
      staleTime: (query) =>
        query.state.data === undefined ? 0 : Number.POSITIVE_INFINITY,
      gcTime: 0,
      retry: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    }),
    // An element keeps the link it plays or shows until that link fails; a
    // save elsewhere swaps nothing under it, and a new link is a new read.
    { type: "no-live-refresh" },
  );

/**
 * The generation of a file's link an element joins: the newest one not yet
 * answered (another element of the same render may have only just created
 * it) or inside its reuse window, not dropped after a failure; otherwise a
 * new one.
 */
const linkGeneration = ({
  queryClient,
  file,
}: {
  queryClient: QueryClient;
  file: string;
}): number => {
  const now = Temporal.Now.instant().epochMilliseconds;
  let newest = -1;
  let joinable: number | null = null;
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: storageLinkKeys.file(file) })) {
    const generation = generationOfKey(query.queryKey);
    if (generation === null) {
      continue;
    }
    newest = Math.max(newest, generation);
    const { data, dataUpdatedAt, isInvalidated, status } = query.state;
    const usable =
      !isInvalidated &&
      (status === "pending" ||
        (status === "success" &&
          v.is(heldLinkSchema, data) &&
          now - dataUpdatedAt < data.freshMs));
    if (usable && (joinable === null || generation > joinable)) {
      joinable = generation;
    }
  }
  return joinable ?? newest + 1;
};

/** When an element asks for its source's bytes. */
export type MediaLoading =
  | { type: "eager" }
  /**
   * Once `element` nears the viewport. It is the box the media is drawn in,
   * the same node in every state: a box replaced while the link loads or
   * after a failure would close the gate and ask again.
   */
  | { type: "lazy"; element: Element | null };

export const EAGER_MEDIA_LOADING = { type: "eager" } as const;

/**
 * What an element shows: nothing yet (a storage link is on its way), the
 * source to load, or nothing because there is none or it failed to load.
 */
export type MediaView =
  | { status: "pending" }
  | { status: "ready"; src: string; onError: () => void }
  | { status: "unavailable" };

const LAZY_ROOT_MARGIN = "200px";

/**
 * A link fetched for an element counts as just issued for this long, or
 * while it may still be reused, whichever is longer. Its failure is then the
 * file's, not the link's: an element loads its source as soon as it has it,
 * so only a link held unplayed outlives this. A floor rather than the reuse
 * window alone, because a short-lived link may have none.
 */
const JUST_ISSUED_MS = 30_000;

/**
 * The one way an element gets an API file's bytes: on a cross-origin API it
 * loads the file's storage link, on the page's own origin the API URL.
 *
 * A link may have run out before its element loads it: one the element
 * joined from another element already showing the file, or one held past its
 * reuse window because the element sat unplayed (`preload="none"` media). Its
 * failure drops it from reuse and moves the element to another link still in
 * its reuse window, else to a fresh one. A link issued for this element
 * failing (or an API URL failing) shows the source as unavailable until it
 * changes. So an element asks for at most one link to show the file and one
 * to renew a link that ran out: one that joined a link already cached starts
 * at most one fresh generation before it gives up.
 */
export const useMediaSource = (
  source: MediaSource | undefined,
  loading: MediaLoading,
): MediaView => {
  const queryClient = useQueryClient();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const load =
    source === undefined ? undefined : mediaLoadFor(source, browserApiOrigin());
  const needsLink = load?.type === "storage_link";
  // Only a storage link is deferred: an element loading the API URL itself
  // keeps the browser's own lazy loading and watches nothing.
  const near = useIntersecting(
    needsLink && loading.type === "lazy" ? loading.element : null,
    { once: true, rootMargin: LAZY_ROOT_MARGIN },
  );
  const linkFile =
    needsLink && (loading.type === "eager" || near) ? load.file : undefined;
  const linkFileUrl = linkFile === undefined ? null : apiFileUrl(linkFile);
  const [generation, setGeneration] = useKeyedState(linkFileUrl, () =>
    linkFileUrl === null
      ? 0
      : linkGeneration({ queryClient, file: linkFileUrl }),
  );
  const linkOptions = storageLinkOptions({
    file: linkFile,
    generation,
    now: () => Temporal.Now.instant().epochMilliseconds,
  });
  const link = useQuery(linkOptions);
  const linkView = queryView(link);
  useQueryViewError(linkView, "useMediaSource:storageLink");

  if (load === undefined) {
    return { status: "unavailable" };
  }
  const ready = (src: string, onError: () => void): MediaView =>
    src === failedSrc
      ? { status: "unavailable" }
      : { status: "ready", src, onError };
  switch (load.type) {
    case "direct":
      return ready(load.url, () => setFailedSrc(load.url));
    case "storage_link": {
      switch (linkView.type) {
        case "pending":
          return { status: "pending" };
        case "error":
        case "empty":
          return { status: "unavailable" };
        case "items":
          break;
        default:
          linkView satisfies never;
          return panic("Unhandled storage link view");
      }
      const { url, freshMs } = linkView.items;
      const { dataUpdatedAt, isFetchedAfterMount } = link;
      return ready(url, () => {
        const heldMs = Temporal.Now.instant().epochMilliseconds - dataUpdatedAt;
        const justIssued =
          isFetchedAfterMount && heldMs < Math.max(freshMs, JUST_ISSUED_MS);
        // Either way no element joins this link again; elements showing it
        // keep it until it fails for them.
        queryClient
          .getQueryCache()
          .find({ queryKey: linkOptions.queryKey, exact: true })
          ?.invalidate();
        if (justIssued) {
          setFailedSrc(url);
          return;
        }
        // A link another element renewed meanwhile, else a fresh one, which
        // arrives issued for this element: its own failure is final.
        setGeneration(
          linkGeneration({ queryClient, file: apiFileUrl(load.file) }),
        );
      });
    }
    default:
      load satisfies never;
      return panic("Unhandled media load");
  }
};
