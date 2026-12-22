import { Fragment, type ReactNode, useRef, useState } from "react";

import { useInfiniteQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@stll/ui/breadcrumb";
import { Button } from "@stll/ui/button";
import { DialogPanel } from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useDebouncedCallback } from "@stll/ui/effects";
import {
  ChevronRightIcon,
  GlobeIcon,
  LibraryIcon,
  UserIcon,
} from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { Loader } from "@stll/ui/loader";
import { SearchField } from "@stll/ui/search-field";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CollectionEmpty } from "@/components/collection-empty";
import type { CollectionSearch } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { detached } from "@/lib/detached";
import { APIError, RETRY_AFTER_MS_DETAIL } from "@/lib/errors/api";

import {
  SHAREPOINT_FILE_GRANT,
  type SharepointFileGrant,
} from "./sharepoint-access.logic";
import { useSharepointConnect, useSharepointViewer } from "./sharepoint-hooks";
import {
  openSharepointDrive,
  openSharepointFolder,
  openSharepointSource,
  sharepointBreadcrumb,
  type SharepointBrowseRefusal,
  sharepointBrowseRefusal,
  type SharepointCrumbLabel,
  sharepointFolderId,
  sharepointItemAction,
  type SharepointPickerLocation,
} from "./sharepoint-picker.logic";
import {
  type SharepointChildItem,
  sharepointChildrenOptions,
  sharepointDrivesOptions,
  sharepointSitesOptions,
} from "./sharepoint-queries";

/*
 * Browsing SharePoint and OneDrive inside a dialog: sites, a site's
 * libraries, then folders. The import dialog picks files here and the save
 * dialog picks a folder; each renders the rows that are not folders.
 */

const SITE_SEARCH_DEBOUNCE_MS = 300;

export const PanelLoader = () => {
  const t = useTranslations();
  return (
    <DialogPanel className="flex min-h-80 items-center justify-center">
      <Loader label={t("common.loading")} />
    </DialogPanel>
  );
};

export const PanelMessage = ({ children }: { children: ReactNode }) => (
  <DialogPanel className="flex min-h-80 flex-col justify-center">
    {children}
  </DialogPanel>
);

/**
 * Connect or reconnect, where a lost or missing grant stops browsing, or a
 * grant without file writing stops saving.
 */
export const ConnectAction = ({
  refusal,
  capabilities,
}: {
  refusal:
    | Extract<
        SharepointBrowseRefusal,
        { type: "not-connected" | "reconnect-required" }
      >
    | { type: "write-not-granted" };
  capabilities: SharepointFileGrant;
}) => {
  const t = useTranslations();
  const connect = useSharepointConnect();
  const message = (() => {
    switch (refusal.type) {
      case "not-connected":
        return t("sharepoint.picker.notConnected");
      case "reconnect-required":
        return t("sharepoint.picker.reconnectRequired");
      case "write-not-granted":
        return t("sharepoint.save.writeNotGranted");
      default:
        refusal satisfies never;
        return panic("Unknown SharePoint connect refusal");
    }
  })();
  return (
    <div className="flex flex-col items-start gap-3 py-6 text-sm">
      <p className="text-pretty">{message}</p>
      <Button
        loading={connect.isPending}
        onClick={() => connect.mutate({ capabilities })}
        size="sm"
      >
        {refusal.type === "not-connected"
          ? t("common.connect")
          : t("common.reconnect")}
      </Button>
    </div>
  );
};

const crumbLabel = (
  label: SharepointCrumbLabel,
  names: { sites: string; onedrive: string },
): string => {
  switch (label.type) {
    case "sites":
      return names.sites;
    case "onedrive":
      return names.onedrive;
    case "name":
      return label.name;
    default:
      label satisfies never;
      return panic("Unknown SharePoint crumb");
  }
};

/** How a place on the way to a folder is named: its own name, or ours. */
export const useSharepointPlaceName = () => {
  const t = useTranslations();
  const names = {
    sites: t("sharepoint.picker.sites"),
    onedrive: t("sharepoint.picker.myOneDrive"),
  };
  return (label: SharepointCrumbLabel) => crumbLabel(label, names);
};

/** Every step from the site list to the current place; each earlier one opens. */
export const SharepointBreadcrumb = ({
  location,
  onNavigate,
}: {
  location: SharepointPickerLocation;
  onNavigate: (location: SharepointPickerLocation) => void;
}) => {
  const t = useTranslations();
  const placeName = useSharepointPlaceName();
  const crumbs = sharepointBreadcrumb(location);
  return (
    <Breadcrumb aria-label={t("common.breadcrumb")}>
      <BreadcrumbList>
        {crumbs.map((crumb, index) => {
          const label = placeName(crumb.label);
          const current = index === crumbs.length - 1;
          return (
            <Fragment key={crumb.key}>
              {index > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">
                {current ? (
                  <BreadcrumbPage>
                    <TruncatedText>{label}</TruncatedText>
                  </BreadcrumbPage>
                ) : (
                  <Button
                    className="max-w-48"
                    onClick={() => onNavigate(crumb.target)}
                    size="xs"
                    variant="ghost"
                  >
                    <TruncatedText>{label}</TruncatedText>
                  </Button>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
};

/**
 * The listing at one place. Folders open on choice; every other item is
 * drawn by `renderItem`, which the dialog owning the browse decides.
 */
export const SharepointLocationList = ({
  location,
  onNavigate,
  renderItem,
}: {
  location: SharepointPickerLocation;
  onNavigate: (location: SharepointPickerLocation) => void;
  renderItem: (item: SharepointChildItem) => ReactNode;
}) => {
  switch (location.type) {
    case "sites":
      return <SitesList onNavigate={onNavigate} />;
    case "drives":
      return <DrivesList location={location} onNavigate={onNavigate} />;
    case "folder":
      return (
        <FolderList
          location={location}
          onNavigate={onNavigate}
          renderItem={renderItem}
        />
      );
    default:
      location satisfies never;
      return panic("Unknown SharePoint picker location");
  }
};

export const browseRefusal = (error: unknown): SharepointBrowseRefusal =>
  APIError.is(error)
    ? sharepointBrowseRefusal({
        code: error.code,
        retryAfterMs: error.details?.[RETRY_AFTER_MS_DETAIL],
      })
    : { type: "other" };

/** A failed listing: the connect prompt for a lost grant, otherwise a retry. */
const ListFailure = ({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) => {
  const t = useTranslations();
  const refusal = browseRefusal(error);
  const failureMessage = (
    failure: Extract<
      SharepointBrowseRefusal,
      { type: "account-refused" | "throttled" | "other" }
    >,
  ) => {
    switch (failure.type) {
      case "account-refused":
        return t("errors.apiCodes.sharepointAccountRefused");
      case "other":
        return t("common.loadFailed");
      case "throttled":
        return failure.retryAfterSeconds === null
          ? t("errors.apiCodes.sharepointThrottled")
          : t("sharepoint.picker.throttledFor", {
              seconds: failure.retryAfterSeconds,
            });
      default:
        failure satisfies never;
        return panic("Unknown SharePoint failure");
    }
  };
  switch (refusal.type) {
    case "not-connected":
    case "reconnect-required":
      // A reconnect keeps the grant to save files where the member gave it;
      // the save dialog asks for that grant again when it is missing.
      return (
        <ConnectAction
          capabilities={SHAREPOINT_FILE_GRANT.read}
          refusal={refusal}
        />
      );
    case "account-refused":
    case "throttled":
    case "other":
      return (
        <div className="flex flex-col items-start gap-2 py-6 text-sm">
          <p className="text-pretty">{failureMessage(refusal)}</p>
          <Button onClick={onRetry} size="sm" variant="outline">
            {t("common.retry")}
          </Button>
        </div>
      );
    default:
      refusal satisfies never;
      return panic("Unknown SharePoint refusal");
  }
};

type PagedList<TItem> =
  | { status: "pending" }
  | { status: "error"; error: unknown; refetch: () => Promise<unknown> }
  | {
      status: "success";
      items: readonly TItem[];
      hasNextPage: boolean;
      isFetchingNextPage: boolean;
      fetchNextPage: () => Promise<unknown>;
    };

/** The shared frame of every listing: loading, failure, rows, load more. */
const PagedRows = <TItem,>({
  list,
  search,
  empty,
  children,
}: {
  list: PagedList<TItem>;
  /** The search the listing answers; null for a listing without one. */
  search: CollectionSearch | null;
  /** What an empty listing says while nothing narrows it. */
  empty: string;
  children: (items: readonly TItem[]) => ReactNode;
}) => {
  const t = useTranslations();
  switch (list.status) {
    case "pending":
      return (
        <div className="flex flex-1 items-center justify-center py-10">
          <Loader label={t("common.loading")} />
        </div>
      );
    case "error":
      return (
        <ListFailure
          error={list.error}
          onRetry={() => detached(list.refetch(), "sharepoint-picker.retry")}
        />
      );
    case "success":
      return (
        <div className="flex flex-col gap-2">
          <List>
            {children(list.items)}
            {list.items.length === 0 && (
              <CollectionEmpty
                filters={null}
                layout="list"
                noRecords={empty}
                search={search}
              />
            )}
          </List>
          {list.hasNextPage && (
            <Button
              className="self-center"
              loading={list.isFetchingNextPage}
              onClick={() =>
                detached(list.fetchNextPage(), "sharepoint-picker.load-more")
              }
              size="sm"
              variant="ghost"
            >
              {t("common.loadMore")}
            </Button>
          )}
        </div>
      );
    default:
      list satisfies never;
      return panic("Unknown listing status");
  }
};

const pagedList = <TItem,>(query: {
  status: "pending" | "error" | "success";
  error: unknown;
  data: { pages: readonly { items: readonly TItem[] }[] } | undefined;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
}): PagedList<TItem> => {
  switch (query.status) {
    case "pending":
      return { status: "pending" };
    case "error":
      return { status: "error", error: query.error, refetch: query.refetch };
    case "success":
      return query.data === undefined
        ? panic("A settled listing carries its pages")
        : {
            status: "success",
            items: query.data.pages.flatMap((page) => page.items),
            hasNextPage: query.hasNextPage,
            isFetchingNextPage: query.isFetchingNextPage,
            fetchNextPage: query.fetchNextPage,
          };
    default:
      query.status satisfies never;
      return panic("Unknown listing status");
  }
};

const NavigationRow = ({
  icon,
  title,
  description,
  onOpen,
}: {
  icon: ReactNode;
  title: string;
  description?: string | null | undefined;
  onOpen: () => void;
}) => (
  <ListItem render={<Button onClick={onOpen} variant="plain" />}>
    <ListItemMedia>{icon}</ListItemMedia>
    <ListItemContent>
      <ListItemTitle>
        <bdi>{title}</bdi>
      </ListItemTitle>
      {description ? (
        <ListItemDescription variant="code">{description}</ListItemDescription>
      ) : null}
    </ListItemContent>
    <ListItemActions>
      <DirectionalIcon
        className="text-foreground-placeholder size-4"
        icon={ChevronRightIcon}
      />
    </ListItemActions>
  </ListItem>
);

const SitesList = ({
  onNavigate,
}: {
  onNavigate: (location: SharepointPickerLocation) => void;
}) => {
  const t = useTranslations();
  const viewer = useSharepointViewer();
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState(toSearchQuery(""));
  const searchFieldRef = useRef<HTMLInputElement>(null);
  const commitSearch = useDebouncedCallback(
    (value: string) => setSearch(toSearchQuery(value)),
    SITE_SEARCH_DEBOUNCE_MS,
  );
  const list = pagedList(
    useInfiniteQuery(sharepointSitesOptions(viewer, search)),
  );

  return (
    <div className="flex flex-col gap-3">
      <SearchField
        ref={searchFieldRef}
        aria-label={t("sharepoint.picker.searchSites")}
        clearLabel={t("common.clearSearch")}
        onValueChange={(value) => {
          setDraft(value);
          commitSearch(value);
        }}
        placeholder={t("sharepoint.picker.searchSites")}
        value={draft}
      />
      {search.length === 0 && (
        <List>
          <NavigationRow
            icon={<UserIcon />}
            onOpen={() =>
              onNavigate(openSharepointSource({ type: "onedrive" }))
            }
            title={t("sharepoint.picker.myOneDrive")}
          />
        </List>
      )}
      <PagedRows
        empty={t("sharepoint.picker.noFollowedSites")}
        list={list}
        search={{
          query: search,
          onClear: () => {
            setDraft("");
            commitSearch.cancel();
            setSearch(toSearchQuery(""));
          },
          field: searchFieldRef,
        }}
      >
        {(sites) =>
          sites.map((site) => (
            <NavigationRow
              description={site.webUrl}
              icon={<GlobeIcon />}
              key={site.id}
              onOpen={() =>
                onNavigate(
                  openSharepointSource({
                    type: "site",
                    site: { id: site.id, name: site.name },
                  }),
                )
              }
              title={site.name}
            />
          ))
        }
      </PagedRows>
    </div>
  );
};

const DrivesList = ({
  location,
  onNavigate,
}: {
  location: Extract<SharepointPickerLocation, { type: "drives" }>;
  onNavigate: (location: SharepointPickerLocation) => void;
}) => {
  const t = useTranslations();
  const viewer = useSharepointViewer();
  const siteId =
    location.source.type === "site" ? location.source.site.id : null;
  const list = pagedList(
    useInfiniteQuery(sharepointDrivesOptions(viewer, siteId)),
  );
  return (
    <PagedRows
      empty={t("sharepoint.picker.noLibraries")}
      list={list}
      search={null}
    >
      {(drives) =>
        drives.map((drive) => (
          <NavigationRow
            icon={<LibraryIcon />}
            key={drive.id}
            onOpen={() =>
              onNavigate(
                openSharepointDrive(location, {
                  id: drive.id,
                  name: drive.name,
                }),
              )
            }
            title={drive.name}
          />
        ))
      }
    </PagedRows>
  );
};

const FolderList = ({
  location,
  onNavigate,
  renderItem,
}: {
  location: Extract<SharepointPickerLocation, { type: "folder" }>;
  onNavigate: (location: SharepointPickerLocation) => void;
  renderItem: (item: SharepointChildItem) => ReactNode;
}) => {
  const t = useTranslations();
  const viewer = useSharepointViewer();
  const list = pagedList(
    useInfiniteQuery(
      sharepointChildrenOptions(viewer, {
        driveId: location.drive.id,
        folderId: sharepointFolderId(location),
      }),
    ),
  );
  return (
    <PagedRows
      empty={t("sharepoint.picker.emptyFolder")}
      list={list}
      search={null}
    >
      {(items) =>
        items.map((item) =>
          sharepointItemAction(item.kind) === "open" ? (
            <NavigationRow
              icon={<EntityKindIcon kind="folder" />}
              key={item.id}
              onOpen={() =>
                onNavigate(
                  openSharepointFolder(location, {
                    id: item.id,
                    name: item.name,
                  }),
                )
              }
              title={item.name}
            />
          ) : (
            <Fragment key={item.id}>{renderItem(item)}</Fragment>
          ),
        )
      }
    </PagedRows>
  );
};
