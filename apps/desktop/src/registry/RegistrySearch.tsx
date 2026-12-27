import { useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  isBusinessRegistryExplicitOnly,
  isBusinessRegistrySlug,
} from "@stll/api-contract/business-registries";
import { DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE } from "@stll/api-contract/desktop-registry";
import type {
  DesktopRegistryConfig,
  DesktopRegistryDefaultFormat,
  DesktopRegistrySearchResponse,
} from "@stll/api-contract/desktop-registry";
import {
  parseRegistryFormatMarkdown,
  stripRegistryFormatMarkdown,
} from "@stll/business-registries/default-formats";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import {
  BusinessRegistryIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  PlusIcon,
  StarIcon,
  StarOffIcon,
} from "@stll/ui/icons";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";

import { accountExpiryDelay } from "../shared/account-expiry";
import { subscribeDesktopEvent } from "../shared/desktop-events";
import { disconnectStepAfter } from "../shared/disconnect-step";
import type { DisconnectStep } from "../shared/disconnect-step";
import { DisconnectDialog } from "../shared/DisconnectDialog";
import { DESKTOP_PLATFORM } from "../shared/use-clipboard-shortcut";
import {
  describeError,
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  registryConnectionFailure,
  registryOperationFailure,
} from "./registry-errors";
import { registryFormatHtml } from "./registry-format";

const SEARCH_DEBOUNCE_MS = 300;
const CONNECTION_FAILURE_MESSAGES = {
  lookup: "registryErrorState",
  connect: "registryErrorConnect",
  role: "registryErrorRole",
  keychain:
    DESKTOP_PLATFORM === "mac"
      ? "registryErrorKeychainMac"
      : "registryErrorKeychainPc",
} as const satisfies Record<
  ReturnType<typeof registryConnectionFailure> | "connect",
  string
>;
// Emitted by the native bridge once a browser handoff stored a credential;
// the non-activating panel gets no focus event to notice it otherwise.
const CONNECTION_CHANGED_EVENT = "desktop-account-changed";

type Connection =
  | { status: "disconnected" }
  | { status: "expired" }
  | { status: "reconnectRequired" }
  | { status: "unavailable" }
  | ({ status: "connected"; expiresAt: string } & DesktopRegistryConfig);

const selectRegistryAfterRefresh = (
  current: string,
  connection: Connection,
): string => {
  if (connection.status !== "connected") {
    return "";
  }
  if (connection.registries.some(({ id }) => id === current)) {
    return current;
  }
  const sole =
    connection.registries.length === 1
      ? connection.registries.at(0)?.id
      : undefined;
  const candidate = connection.defaultRegistryId ?? sole;
  return candidate !== undefined && !isBusinessRegistryExplicitOnly(candidate)
    ? candidate
    : "";
};

type SearchButtonState = {
  connected: boolean;
  query: string;
  composing: boolean;
  status: SearchState["status"];
};

const canConfirmRegistrySearch = ({
  connected,
  query,
  composing,
  status,
}: SearchButtonState): boolean =>
  connected && query.length > 0 && !composing && status === "idle";

const registrySearchHint = (
  t: ReturnType<typeof useTranslations<"clipboard">>,
  connection: Connection | null,
  registryId: string,
) => {
  if (connection?.status !== "connected") {
    return t("registryDisconnected");
  }
  const registry = connection.registries.find(({ id }) => id === registryId);
  if (!registry) {
    return t("registrySelect");
  }
  const capabilities = registry.searchCapabilities;
  if (capabilities?.nameSearch !== "unsupported") {
    // Isolated so a left-to-right registry name keeps its order in a
    // right-to-left sentence.
    return t("registrySearchHint", { registry: `⁨${registry.name}⁩` });
  }
  return t("registryIdentifierSearchHint", {
    identifiers: capabilities.identifierKinds.join(", "),
  });
};
type RegistryEmptyTextOptions = {
  awaitsConfirmation: boolean;
  connection: Connection | null;
  query: string;
  registryId: string;
  searchStatus: SearchState["status"];
  settingsT: ReturnType<typeof useTranslations<"settings">>;
  t: ReturnType<typeof useTranslations<"clipboard">>;
};

/** What the registry rail says while it shows no company. */
const registryEmptyText = ({
  awaitsConfirmation,
  connection,
  query,
  registryId,
  searchStatus,
  settingsT,
  t,
}: RegistryEmptyTextOptions) => {
  if (connection === null) {
    return t("registryLoading");
  }
  if (connection.status === "expired") {
    return settingsT("connectionExpiredDescription");
  }
  if (connection.status !== "connected") {
    return t("registryDisconnected");
  }
  if (connection.registries.length === 0) {
    return t("registryUnavailable");
  }
  const registry = connection.registries.find(({ id }) => id === registryId);
  if (!registry) {
    return t("registrySelect");
  }
  if (searchStatus === "loading") {
    return t("registrySearching");
  }
  if (searchStatus === "ready") {
    return t("registryEmpty");
  }
  if (awaitsConfirmation) {
    return t("registryConfirmSearch", {
      query,
      registry: `⁨${registry.name}⁩`,
    });
  }
  return registrySearchHint(t, connection, registryId);
};
export type DesktopConnectionStatus = Connection["status"] | "loading";
type ResultCard = Omit<
  DesktopRegistrySearchResponse["results"][number],
  "rendered"
> & {
  /** Normalised at the boundary: an older API sends only `text`. */
  rendered: string;
  formatId: string | null;
  status: "ready" | "formatting";
};
type SearchState =
  | { status: "idle" }
  | { status: "loading"; scope: string }
  | ({
      status: "ready";
      scope: string;
      results: ResultCard[];
      formats: DesktopRegistrySearchResponse["formats"];
    } & DesktopRegistryDefaultFormat);

type RegistrySearchProps = {
  query: string;
  composing: boolean;
  source: "clips" | "registry";
  /** The query was typed to search clips: a registry gets it only once the
   *  user asks, with Enter, the search button or by choosing a registry. */
  queryHeld: boolean;
  /** The window owns the question, so its shortcuts wait for the answer. */
  disconnecting: DisconnectStep;
  onDisconnectingChange: (next: DisconnectStep) => void;
  onQueryReleased: () => void;
  onConnectAccount: () => Promise<unknown>;
  onConnectionFlowChange: (flow: "signIn" | "idle") => void;
  /** The shared search field; in registry scope Enter starts the search now and ArrowUp focuses the highlighted result. */
  searchInput: RefObject<HTMLInputElement | null>;
  children: (slots: {
    connectionStatus: DesktopConnectionStatus;
    connectionError: string | null;
    connectControl: ReactNode;
    retryConnection: () => void;
    controls: ReactNode;
    results: ReactNode;
    feedback: ReactNode;
  }) => ReactElement;
};

// A register read only on explicit request (ORSR, ERÚ) waits for the search button.
const isExplicitSearchRegistry = (registryId: string): boolean =>
  isBusinessRegistrySlug(registryId) &&
  isBusinessRegistryExplicitOnly(registryId);

// This surface receives only the text typed in the search field. Clipboard
// history remains owned by ClipboardApp and is never a registry request input.
export const RegistrySearch = ({
  query,
  composing,
  source,
  queryHeld,
  onQueryReleased,
  disconnecting,
  onDisconnectingChange,
  onConnectAccount,
  onConnectionFlowChange,
  searchInput,
  children,
}: RegistrySearchProps) => {
  const t = useTranslations("clipboard");
  const settingsT = useTranslations("settings");
  const [connection, setConnection] = useState<Connection | null>(null);
  const [connectionReadAttempt, setConnectionReadAttempt] = useState(0);
  const retryConnection = () =>
    setConnectionReadAttempt((current) => current + 1);
  const [registryId, setRegistryId] = useState("");
  const [searchState, setSearchState] = useState<SearchState>({
    status: "idle",
  });
  const [failure, setFailure] = useState<{
    scope: string;
    message: string;
  } | null>(null);
  const [connectionFailure, setConnectionFailure] = useState<
    keyof typeof CONNECTION_FAILURE_MESSAGES | null
  >(null);
  const [attempt, setAttempt] = useState(0);
  const connectionRefresh = useRef<() => void>(() => undefined);
  const [activeResultId, setActiveResultId] = useState<string | null>(null);
  const generation = useRef(0);
  // The search the user confirmed with Enter: it skips the debounce. A new
  // object per Enter, so confirming the same query again retries a failure.
  const [confirmedSearch, setConfirmedSearch] = useState<{
    scope: string;
  } | null>(null);
  const lastExplicitSearch = useRef<typeof confirmedSearch>(null);
  const connectionGeneration = useRef(0);
  const rail = useRef<HTMLDivElement>(null);
  const formatRequests = useRef(new Map<string, number>());
  const defaultFormatRequests = useRef(0);
  const [savingDefaultFormat, setSavingDefaultFormat] = useState(false);
  const connectionError =
    connectionFailure === null
      ? null
      : t(CONNECTION_FAILURE_MESSAGES[connectionFailure]);
  const searchError = t("registryErrorSearch");
  const roleError = t("registryErrorRole");
  const operationError = (error: unknown, fallback: string) =>
    registryOperationFailure(error) === "role" ? roleError : fallback;
  const connected = connection?.status === "connected";
  const formatType =
    connection?.status === "connected"
      ? connection.registries.find(({ id }) => id === registryId)?.formatType
      : undefined;
  const trimmedQuery = query.trim();
  const requiresExplicitSearch = isExplicitSearchRegistry(registryId);
  const awaitsConfirmation =
    trimmedQuery.length > 0 && (queryHeld || requiresExplicitSearch);
  const scope = JSON.stringify([
    source,
    registryId,
    trimmedQuery,
    composing,
    attempt,
  ]);
  const errorMessage =
    failure?.scope === scope ? failure.message : connectionError;
  const setError = (message: string | null) =>
    setFailure(message === null ? null : { scope, message });

  useMountEffect(() => {
    let disposed = false;
    const refresh = () => {
      const request = ++connectionGeneration.current;
      generation.current += 1;
      void invoke<Connection>("registry_get_state")
        .then((resolved) => {
          if (disposed || request !== connectionGeneration.current) {
            return;
          }
          setConnection(resolved);
          setRegistryId((current) =>
            selectRegistryAfterRefresh(current, resolved),
          );
          setConnectionFailure(null);
          setAttempt((current) => current + 1);
          return;
        })
        .catch((error: unknown) => {
          if (disposed || request !== connectionGeneration.current) {
            return;
          }
          setConnection({ status: "unavailable" });
          setConnectionFailure(registryConnectionFailure(error));
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    const stopListening = subscribeDesktopEvent({
      event: CONNECTION_CHANGED_EVENT,
      handler: refresh,
      // Focus still refreshes the panel, so a lost subscription only delays
      // the update; record it rather than surface it.
      onError: (rejection) => {
        reportDesktopError({
          code: DESKTOP_TELEMETRY_ERROR_CODES.eventSubscriptionFailed,
          operation: DESKTOP_TELEMETRY_OPERATIONS.registryConnectionSubscribe,
          ...rejectionReason(rejection),
          window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
        });
      },
    });
    connectionRefresh.current = refresh;
    return () => {
      disposed = true;
      generation.current += 1;
      window.removeEventListener("focus", refresh);
      stopListening();
    };
  });

  useExternalSyncEffect(() => {
    if (connectionReadAttempt === 0) {
      return;
    }
    connectionRefresh.current();
  }, [connectionReadAttempt]);

  const connectionExpiresAt =
    connection?.status === "connected" ? connection.expiresAt : null;
  useExternalSyncEffect(() => {
    if (!connectionExpiresAt) {
      return () => undefined;
    }
    const timer = window.setTimeout(
      () => connectionRefresh.current(),
      accountExpiryDelay(
        connectionExpiresAt,
        Temporal.Now.instant().epochMilliseconds,
      ),
    );
    return () => window.clearTimeout(timer);
  }, [connectionExpiresAt]);

  useExternalSyncEffect(() => {
    const request = ++generation.current;
    formatRequests.current.clear();
    if (
      source !== "registry" ||
      !connected ||
      !registryId ||
      !trimmedQuery ||
      composing ||
      queryHeld ||
      (requiresExplicitSearch &&
        (confirmedSearch?.scope !== scope ||
          confirmedSearch === lastExplicitSearch.current))
    ) {
      return () => {
        generation.current += 1;
      };
    }
    const search = () => {
      if (requiresExplicitSearch) {
        lastExplicitSearch.current = confirmedSearch;
      }
      setSearchState({
        status: "loading",
        scope,
      });
      setFailure(null);
      void invoke<DesktopRegistrySearchResponse>("registry_search", {
        registry: registryId,
        query: trimmedQuery,
      })
        .then((response) => {
          if (generation.current !== request) {
            return;
          }
          setSearchState({
            status: "ready",
            scope,
            formats: response.formats,
            defaultFormatId: response.defaultFormatId,
            defaultFormatSource: response.defaultFormatSource,
            results: response.results.map((result) => ({
              ...result,
              rendered: result.rendered ?? result.text,
              formatId: response.defaultFormatId,
              status: "ready",
            })),
          });
          return;
        })
        .catch((error: unknown) => {
          if (generation.current !== request) {
            return;
          }
          setSearchState({ status: "idle" });
          setFailure({
            scope,
            message:
              registryOperationFailure(error) === "role"
                ? roleError
                : searchError,
          });
        });
    };
    const timer = setTimeout(
      search,
      confirmedSearch?.scope === scope ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => {
      clearTimeout(timer);
      generation.current += 1;
    };
  }, [
    source,
    connected,
    registryId,
    trimmedQuery,
    composing,
    scope,
    confirmedSearch,
    queryHeld,
    requiresExplicitSearch,
    searchError,
    roleError,
  ]);

  // Holding a query drops the search it had running, whose answer never
  // comes: it is idle until the user asks again.
  const abandoned = queryHeld && searchState.status === "loading";
  const currentSearch =
    searchState.status !== "idle" &&
    searchState.scope === scope &&
    !composing &&
    !abandoned
      ? searchState
      : ({ status: "idle" } as const);
  // Leaves any other dialog the window opened meanwhile alone.
  const showFilesLeft = (files: unknown) => {
    const step = disconnectStepAfter(files);
    if (step !== "idle") {
      onDisconnectingChange(step);
    }
  };
  const connect = () => {
    generation.current += 1;
    setSearchState({ status: "idle" });
    setError(null);
    setConnectionFailure(null);
    onConnectionFlowChange("signIn");
    const reconnect = async () => {
      if (connection?.status === "reconnectRequired") {
        const files = await invoke<unknown>("account_disconnect");
        setConnection({ status: "disconnected" });
        showFilesLeft(files);
      }
      await onConnectAccount();
    };
    void reconnect().catch(() => {
      onConnectionFlowChange("idle");
      setConnectionFailure("connect");
    });
  };
  const disconnect = async (): Promise<DestructiveConfirmOutcome> => {
    connectionGeneration.current += 1;
    generation.current += 1;
    setSearchState({ status: "idle" });
    const files = await Result.tryPromise(async () =>
      invoke<unknown>("account_disconnect"),
    );
    if (files.isErr()) {
      return { type: "failed", message: t("registryErrorDisconnect") };
    }
    connectionGeneration.current += 1;
    setConnection({ status: "disconnected" });
    onDisconnectingChange(disconnectStepAfter(files.value));
    setRegistryId("");
    setError(null);
    return "keep-open";
  };
  // The highlighted result: the last one focused, else the first, so ArrowUp
  // from the search field always has a target.
  const activeResult =
    currentSearch.status === "ready"
      ? (currentSearch.results.find(({ id }) => id === activeResultId) ??
        currentSearch.results.at(0) ??
        null)
      : null;
  const copy = (card: ResultCard) => {
    if (card.status !== "ready" || currentSearch.status !== "ready") {
      return;
    }
    // Both representations come from the same rendered output, so the rich
    // and plain pasteboard flavours can never describe different companies.
    void invoke("registry_copy", {
      text: stripRegistryFormatMarkdown(card.rendered),
      html: registryFormatHtml(card.rendered),
    }).catch(() => setError(t("registryErrorCopy")));
  };
  const format = (card: ResultCard, formatId: string | null) => {
    if (
      card.status !== "ready" ||
      card.formatId === formatId ||
      currentSearch.status !== "ready"
    ) {
      return;
    }
    const request = generation.current;
    const operation = (formatRequests.current.get(card.id) ?? 0) + 1;
    formatRequests.current.set(card.id, operation);
    setError(null);
    setSearchState((current) =>
      current.status === "ready"
        ? {
            ...current,
            results: current.results.map((result) =>
              result.id === card.id
                ? { ...result, status: "formatting" }
                : result,
            ),
          }
        : current,
    );
    void invoke<{ text: string; rendered?: string }>("registry_format", {
      registry: registryId,
      id: card.id,
      formatId,
    })
      .then(({ text, rendered = text }) => {
        if (
          request !== generation.current ||
          formatRequests.current.get(card.id) !== operation
        ) {
          return;
        }
        setSearchState((current) =>
          current.status === "ready"
            ? {
                ...current,
                results: current.results.map((result) =>
                  result.id === card.id
                    ? { ...result, text, rendered, formatId, status: "ready" }
                    : result,
                ),
              }
            : current,
        );
        return;
      })
      .catch((error: unknown) => {
        if (
          request !== generation.current ||
          formatRequests.current.get(card.id) !== operation
        ) {
          return;
        }
        setSearchState((current) =>
          current.status === "ready"
            ? {
                ...current,
                results: current.results.map((result) =>
                  result.id === card.id
                    ? { ...result, status: "ready" }
                    : result,
                ),
              }
            : current,
        );
        setError(operationError(error, t("registryErrorFormat")));
      });
  };
  // The reply carries the default the member now resolves to: clearing a
  // personal choice hands them back the organization's, which is not `null`.
  //
  // One default per registry, so the counter is the component's, not a card's:
  // only the newest save may land, or a slow first reply would overwrite the
  // choice a later one already recorded.
  const setDefaultFormat = (formatId: string | null) => {
    const request = generation.current;
    defaultFormatRequests.current += 1;
    const operation = defaultFormatRequests.current;
    setError(null);
    setSavingDefaultFormat(true);
    void invoke<DesktopRegistryDefaultFormat>("registry_set_default_format", {
      registry: registryId,
      formatId,
    })
      .then(({ defaultFormatId, defaultFormatSource }) => {
        if (defaultFormatRequests.current !== operation) {
          return;
        }
        setSavingDefaultFormat(false);
        if (request !== generation.current) {
          return;
        }
        setSearchState((current) =>
          current.status === "ready"
            ? { ...current, defaultFormatId, defaultFormatSource }
            : current,
        );
        return;
      })
      .catch((error: unknown) => {
        if (defaultFormatRequests.current !== operation) {
          return;
        }
        setSavingDefaultFormat(false);
        setError(operationError(error, t("registryErrorSetDefaultFormat")));
      });
  };
  const openCompanyFormat = (card: ResultCard) => {
    setError(null);
    void invoke("registry_open_company_format", {
      registry: registryId,
      id: card.id,
    }).catch((error: unknown) => {
      reportDesktopError({
        code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
        detail: describeError(error),
        operation: DESKTOP_TELEMETRY_OPERATIONS.clipboardExternalOpen,
        window: DESKTOP_TELEMETRY_WINDOWS.clipboard,
      });
      setError(t("errorOpenStella"));
    });
  };

  const confirmSearch = useLatestCallback(() => {
    onQueryReleased();
    setConfirmedSearch({ scope });
  });

  useExternalSyncEffect(() => {
    const input = searchInput.current;
    if (source !== "registry" || !input) {
      return () => undefined;
    }
    const handleSearchKey = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }
      // Enter in the search field only searches: it never copies or closes
      // the window. Copying is Enter on a focused result card.
      if (event.key === "Enter") {
        event.preventDefault();
        // Only a search that has not started yet is brought forward, so a
        // second Enter never repeats a request already in flight or shown.
        if (currentSearch.status === "idle") {
          confirmSearch();
        }
        return;
      }
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        activeResult === null
      ) {
        return;
      }
      if (event.key === "ArrowUp") {
        // The rail sits above the field: hand focus to the highlighted card.
        event.preventDefault();
        rail.current
          ?.querySelector<HTMLElement>(
            `[data-registry-result="${CSS.escape(activeResult.id)}"] [data-registry-card]`,
          )
          ?.focus();
        return;
      }
    };
    input.addEventListener("keydown", handleSearchKey);
    return () => input.removeEventListener("keydown", handleSearchKey);
  }, [activeResult, confirmSearch, currentSearch.status, searchInput, source]);
  const emptyText = registryEmptyText({
    awaitsConfirmation,
    connection,
    query: trimmedQuery,
    registryId,
    searchStatus: currentSearch.status,
    settingsT,
    t,
  });

  // Scope switching lives on the scope button; the registry row only chooses
  // which registry the active scope searches.
  const controls =
    source === "registry" ? (
      <div
        role="group"
        aria-label={t("externalRegistry")}
        className="flex h-11 min-w-0 items-center gap-1"
        data-registry-controls
      >
        <Menu>
          <MenuTrigger
            render={
              <Button
                variant="ghost"
                className="h-11 max-w-48 min-w-0 text-xs"
                disabled={!connected}
                disabledReason={
                  connection?.status === "unavailable"
                    ? t("registryErrorState")
                    : emptyText
                }
              />
            }
            aria-label={t("registrySelect")}
          >
            <BusinessRegistryIcon aria-hidden="true" className="size-4" />
            <TruncatedText hint={false}>
              {connected
                ? (connection.registries.find(({ id }) => id === registryId)
                    ?.name ?? t("registrySelect"))
                : t("registrySelect")}
            </TruncatedText>
            <ChevronDownIcon aria-hidden="true" className="size-3.5" />
          </MenuTrigger>
          <MenuPopup align="start">
            <MenuRadioGroup value={registryId}>
              {connected
                ? connection.registries.map(({ id, name }) => (
                    <MenuRadioItem
                      key={id}
                      value={id}
                      closeOnClick
                      onClick={() => {
                        onQueryReleased();
                        setRegistryId(id);
                      }}
                    >
                      {name}
                    </MenuRadioItem>
                  ))
                : null}
            </MenuRadioGroup>
            {connected ? (
              <>
                <MenuSeparator />
                <MenuItem onClick={() => onDisconnectingChange("asking")}>
                  {t("registryDisconnect")}
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
        {requiresExplicitSearch || awaitsConfirmation ? (
          <Button
            variant="ghost"
            className="h-11 text-xs"
            disabled={
              !canConfirmRegistrySearch({
                connected,
                query: trimmedQuery,
                composing,
                status: currentSearch.status,
              })
            }
            disabledReason={emptyText}
            onClick={() => {
              confirmSearch();
              searchInput.current?.focus();
            }}
          >
            {t("registrySearch")}
          </Button>
        ) : null}
      </div>
    ) : null;
  const results = (
    <main
      aria-label={t("registrySearch")}
      className="relative min-h-0 flex-1"
      data-registry-results
    >
      {currentSearch.status === "ready" && currentSearch.results.length > 0 ? (
        <div
          role="group"
          aria-label={t("registrySearch")}
          ref={rail}
          className="absolute inset-0 flex scrollbar-none items-stretch gap-3 overflow-x-auto px-5 py-1"
        >
          {currentSearch.results.map((card) => (
            <article
              key={card.id}
              aria-current={activeResult?.id === card.id ? "true" : undefined}
              className="clipboard-card relative flex min-h-0 w-[246px] shrink-0 flex-col overflow-hidden rounded-2xl"
              data-registry-result={card.id}
            >
              <Button
                data-registry-card
                disabled={card.status === "formatting"}
                disabledReason={t("registryFormatting")}
                onKeyDown={(event) => {
                  if (
                    event.nativeEvent.isComposing ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    event.shiftKey ||
                    !(event.target instanceof HTMLButtonElement) ||
                    !Object.hasOwn(event.target.dataset, "registryCard")
                  ) {
                    return;
                  }
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    searchInput.current?.focus();
                    return;
                  }
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
                    return;
                  }
                  event.preventDefault();
                  const cards = Array.from(
                    rail.current?.querySelectorAll<HTMLButtonElement>(
                      "[data-registry-card]:not(:disabled)",
                    ) ?? [],
                  );
                  const step =
                    (event.key === "ArrowRight" ? 1 : -1) *
                    (document.documentElement.dir === "rtl" ? -1 : 1);
                  cards
                    .at(
                      Math.max(
                        0,
                        Math.min(
                          cards.length - 1,
                          cards.indexOf(event.target) + step,
                        ),
                      ),
                    )
                    ?.focus();
                }}
                onClick={() => copy(card)}
                onFocus={(event) => {
                  setActiveResultId(card.id);
                  event.currentTarget.scrollIntoView({
                    block: "nearest",
                    inline: "nearest",
                  });
                }}
                // A button centres its content vertically; a column pinned to
                // the start keeps a short result at the top of a tall card.
                className="flex min-h-0 flex-1 flex-col justify-start overflow-y-auto"
                // The card clips its overflow; an outside ring would be cut
                // off.
                focusRing="inside"
                variant="plain"
              >
                <div className="px-4 py-3">
                  <TruncatedText
                    className="text-sm font-semibold"
                    render={<h2 dir="auto">{card.name}</h2>}
                    tooltip={card.name}
                  />
                  <p
                    className="text-foreground-muted mt-2 text-xs whitespace-pre-wrap"
                    dir="auto"
                  >
                    {parseRegistryFormatMarkdown(card.rendered).map(
                      ({ text: runText, style, start }) => {
                        if (style === "bold") {
                          return <strong key={start}>{runText}</strong>;
                        }
                        if (style === "italic") {
                          return <em key={start}>{runText}</em>;
                        }
                        return <span key={start}>{runText}</span>;
                      },
                    )}
                  </p>
                  {card.tradeRegister ? (
                    <TradeRegisterPreview preview={card.tradeRegister} />
                  ) : null}
                </div>
              </Button>
              <footer className="clipboard-card-footer flex h-12 shrink-0 items-center px-2">
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        className="h-11 w-full justify-between text-xs"
                        variant="ghost"
                        disabled={card.status === "formatting"}
                        disabledReason={t("registryFormatting")}
                      />
                    }
                    aria-label={t("registryFormat")}
                  >
                    <TruncatedText hint={false}>
                      {currentSearch.formats.find(
                        ({ id }) => id === card.formatId,
                      )?.name ?? t("registryDefaultFormat")}
                    </TruncatedText>
                    <ChevronDownIcon aria-hidden="true" className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup align="start" side="top">
                    <MenuRadioGroup value={card.formatId ?? ""}>
                      <MenuRadioItem
                        value=""
                        closeOnClick
                        onClick={() => format(card, null)}
                      >
                        {t("registryDefaultFormat")}
                      </MenuRadioItem>
                      {currentSearch.formats.map(({ id, name }) => (
                        <MenuRadioItem
                          key={id}
                          value={id}
                          closeOnClick
                          onClick={() => format(card, id)}
                        >
                          {name}
                        </MenuRadioItem>
                      ))}
                    </MenuRadioGroup>
                    <MenuSeparator />
                    <DefaultFormatItem
                      formatId={card.formatId}
                      defaultFormatId={currentSearch.defaultFormatId}
                      defaultFormatSource={currentSearch.defaultFormatSource}
                      saving={savingDefaultFormat}
                      onSelect={setDefaultFormat}
                    />
                    <MenuItem
                      closeOnClick
                      onClick={() => openCompanyFormat(card)}
                    >
                      <PlusIcon aria-hidden="true" />
                      {t(
                        formatType === "registry-reference"
                          ? "registryAddRegistryFormat"
                          : "registryAddCompanyFormat",
                      )}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              </footer>
            </article>
          ))}
        </div>
      ) : (
        <div className="text-foreground-muted absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <p role="status" className="max-w-sm text-sm">
            {errorMessage ? "" : emptyText}
          </p>
          {connection !== null &&
          !connected &&
          connection.status !== "unavailable" ? (
            <Button className="min-h-11" onClick={connect}>
              {connection.status === "expired" ||
              connection.status === "reconnectRequired"
                ? settingsT("reconnectToStella")
                : t("registryConnect")}
            </Button>
          ) : null}
          {connection?.status === "unavailable" ? (
            <Button className="min-h-11" onClick={retryConnection}>
              {t("registryRetry")}
            </Button>
          ) : null}
        </div>
      )}
    </main>
  );
  const feedback = (
    <div id="registry-error" className="min-w-0">
      {source === "registry" && errorMessage ? (
        <p
          className="text-foreground-muted flex min-w-0 items-center gap-1.5 text-xs"
          role="alert"
          aria-atomic="true"
        >
          <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {/* A long registry error truncates; the tooltip gives it back. */}
          <TruncatedText>{errorMessage}</TruncatedText>
        </p>
      ) : null}
    </div>
  );
  const content = children({
    controls,
    results,
    feedback,
    connectionStatus: connection?.status ?? "loading",
    connectionError,
    connectControl: (
      <Button className="min-h-11 rounded-xl" onClick={connect} type="button">
        {settingsT(
          connection?.status === "expired" ||
            connection?.status === "reconnectRequired"
            ? "reconnectToStella"
            : "connectToStella",
        )}
      </Button>
    ),
    retryConnection,
  });
  return (
    <>
      {content}
      <DisconnectDialog
        onChange={onDisconnectingChange}
        onDisconnect={disconnect}
        step={disconnecting}
      />
    </>
  );
};

type DefaultFormatItemProps = DesktopRegistryDefaultFormat & {
  /** The format this card currently renders with. */
  formatId: string | null;
  /** A save is in flight; only its reply may change the default. */
  saving: boolean;
  onSelect: (formatId: string | null) => void;
};

/**
 * Pin the card's format as the member's default, or, on the built-in format,
 * give the choice back to the organization's default. Nothing is offered for a
 * selection that already is the member's default, nor a clear with no personal
 * choice to clear.
 */
const DefaultFormatItem = ({
  defaultFormatId,
  defaultFormatSource,
  formatId,
  saving,
  onSelect,
}: DefaultFormatItemProps) => {
  const t = useTranslations("clipboard");
  if (
    formatId === defaultFormatId &&
    defaultFormatSource === DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE.user
  ) {
    return null;
  }
  if (formatId === null) {
    if (defaultFormatSource !== DESKTOP_REGISTRY_DEFAULT_FORMAT_SOURCE.user) {
      return null;
    }
    return (
      <MenuItem closeOnClick disabled={saving} onClick={() => onSelect(null)}>
        <StarOffIcon aria-hidden="true" />
        {t("registryClearDefaultFormat")}
      </MenuItem>
    );
  }
  return (
    <MenuItem closeOnClick disabled={saving} onClick={() => onSelect(formatId)}>
      <StarIcon aria-hidden="true" />
      {t("registryUseAsDefaultFormat")}
    </MenuItem>
  );
};

const TradeRegisterPreview = ({
  preview,
}: {
  preview: NonNullable<ResultCard["tradeRegister"]>;
}) => {
  const t = useTranslations("clipboard");
  switch (preview.status) {
    case "complete":
      return (
        <div className="text-foreground-muted mt-2 text-xs">
          <p>{t("registryActiveTradeLicences")}</p>
          {preview.activeLicences.length > 0 ? (
            <ul className="list-disc ps-4">
              {preview.activeLicences.map((subject) => (
                <li key={subject ?? ""}>
                  <bdi>{subject ?? t("registryTradeLicence")}</bdi>
                </li>
              ))}
            </ul>
          ) : (
            <p>{t("registryNoActiveTradeLicences")}</p>
          )}
        </div>
      );
    case "not_found":
      return (
        <p className="text-foreground-muted mt-2 text-xs">
          {t("registryNoActiveTradeLicences")}
        </p>
      );
    case "unavailable":
      return (
        <p className="text-foreground-muted mt-2 text-xs">
          {t("registryTradeRegisterUnavailable")}
        </p>
      );
    default:
      preview satisfies never;
      return panic("Unexpected trade register status");
  }
};
