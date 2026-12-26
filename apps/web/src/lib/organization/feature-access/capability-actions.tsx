import { createContext, createElement, use, useId, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactElement, ReactNode } from "react";

import { queryOptions, useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { canRunAIAction } from "@stll/api-contract/organization-ai-availability";
import type {
  AIActionKind,
  ComputerAIAvailability,
} from "@stll/api-contract/organization-ai-availability";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { MenuItem } from "@stll/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";

import { desktopPresenceOptions } from "@/features/desktop/desktop-presence";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { api } from "@/lib/api";
import { roleOptions } from "@/lib/auth-queries";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { deepLAvailabilityOptions } from "@/lib/deepl/queries";
import { unwrapApiResponse } from "@/lib/errors/api";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";
import { optionalOrganizationSettingsOptions } from "@/queries/organization-settings";

import {
  canStartChat,
  CAPABILITY_REASON_KEYS,
  isCapabilityActionVisible,
  resolveActionCapabilities,
} from "./action-capabilities.logic";
import type {
  ActionCapabilities,
  ActionDescriptor,
  Capability,
} from "./action-capabilities.logic";

/** Whether the deployment reads scans now: a state of its workers. */
const documentOcrAvailabilityOptions = (organizationId: string) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["document-ocr-availability", organizationId],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["organization-settings"]["document-ocr-availability"].get({
            fetch: { signal },
          }),
        ),
      staleTime: 30_000,
    }),
    // Whether the deployment's OCR worker runs; no saved setting decides it.
    { type: "independent" },
  );

const ActionCapabilitiesContext = createContext<ActionCapabilities | null>(
  null,
);
/** Explicit fixtures use the same renderer and resolver contract as live surfaces. */
export const ActionCapabilitiesProvider = ({
  value,
  children,
}: {
  value: ActionCapabilities;
  children: ReactNode;
}) => (
  <ActionCapabilitiesContext value={value}>
    {children}
  </ActionCapabilitiesContext>
);

/** The kind whose answer `ai` gives, for an action that asks about AI. */
const aiActionKindOf = (action: ActionDescriptor): AIActionKind | null => {
  if (action.capability === "ai") {
    return action.actionKind;
  }
  return action.capability === "translation"
    ? "document-translation.start"
    : null;
};

const useLiveActionCapabilities = (
  observe: boolean,
  action: ActionDescriptor,
): ActionCapabilities => {
  const { capability } = action;
  const aiActionKind = aiActionKindOf(action);
  const user = useMaybeAuthenticatedUser();
  const organizationId = user?.activeOrganizationId ?? "";
  const enabled = observe && user !== null && capability !== null;
  const needs = (value: Capability) =>
    enabled &&
    (capability === value ||
      (capability === "translation" && (value === "ai" || value === "deepl")));
  const aiQuery = useQuery({
    ...aiAvailabilityOptions({ organizationId, userId: user?.id ?? "" }),
    enabled: needs("ai") || needs("chat") || needs("cloudChat"),
    retry: false,
  });
  const deeplQuery = useQuery(
    deepLAvailabilityOptions({ organizationId, open: needs("deepl") }),
  );
  const ocrQuery = useQuery({
    ...documentOcrAvailabilityOptions(organizationId),
    enabled: needs("ocr"),
    retry: false,
  });
  const desktopQuery = useQuery({
    ...desktopPresenceOptions({ organizationId, userId: user?.id ?? "" }),
    enabled: needs("desktop"),
  });
  const settingsQuery = useQuery({
    ...optionalOrganizationSettingsOptions({
      organizationId: user?.activeOrganizationId ?? null,
      userId: user?.id ?? "",
    }),
    enabled: needs("verification") || needs("legalLists"),
  });
  const roleQuery = useQuery({ ...roleOptions, enabled });
  const ai = queryView(aiQuery);
  const deepl = queryView(deeplQuery);
  const ocr = queryView(ocrQuery);
  const desktop = queryView(desktopQuery);
  const settings = queryView(settingsQuery);
  const role = queryView(roleQuery);
  useQueryViewError(ai, "useLiveActionCapabilities:query");
  useQueryViewError(deepl, "useLiveActionCapabilities:query-2");
  useQueryViewError(ocr, "useLiveActionCapabilities:query-3");
  useQueryViewError(desktop, "useLiveActionCapabilities:query-4");
  useQueryViewError(settings, "useLiveActionCapabilities:query-5");
  useQueryViewError(role, "useLiveActionCapabilities:query-6");
  return resolveActionCapabilities({
    role: role.type === "items" ? role.items : undefined,
    ai:
      aiActionKind === null
        ? undefined
        : capabilityObservation(ai, (items) =>
            canRunAIAction(items, aiActionKind),
          ),
    chat: capabilityObservation(ai, canStartChat),
    cloudChat: capabilityObservation(ai, (items) =>
      canRunAIAction(items, "chat.send"),
    ),
    deepl: capabilityObservation(deepl, (items) => items.configured),
    ocr: capabilityObservation(ocr, (items) => items),
    desktop: capabilityObservation(desktop, (items) => items.type),
    settings: capabilityObservation(settings, (items) => items),
  });
};

function capabilityObservation<T, TValue>(
  view: QueryView<T, unknown>,
  project: (items: T) => TValue,
): TValue | undefined | { status: "error" } {
  switch (view.type) {
    case "items":
      return project(view.items);
    case "error":
      return { status: "error" };
    case "pending":
    case "empty":
      return undefined;
    default:
      view satisfies never;
      return panic("Unknown capability observation");
  }
}

export const useActionCapabilities = (
  action: ActionDescriptor,
): ActionCapabilities => {
  const fixture = use(ActionCapabilitiesContext);
  const live = useLiveActionCapabilities(fixture === null, action);
  return fixture ?? live;
};

/** Whether an AI action can start now, for a hook that draws no control. */
export const useAIActionAvailability = (
  actionKind: AIActionKind,
  { enabled }: { enabled: boolean },
): "pending" | "available" | "unavailable" => {
  const user = useMaybeAuthenticatedUser();
  const view = queryView(
    useQuery({
      ...aiAvailabilityOptions({
        organizationId: user?.activeOrganizationId ?? "",
        userId: user?.id ?? "",
      }),
      enabled: enabled && user !== null,
    }),
  );
  useQueryViewError(view, "useAIActionAvailability:query");
  switch (view.type) {
    case "items":
      return view.refetchError === undefined &&
        canRunAIAction(view.items, actionKind)
        ? "available"
        : "unavailable";
    case "pending":
      return "pending";
    case "error":
    case "empty":
      return "unavailable";
    default:
      view satisfies never;
      return panic("Unknown AI availability view");
  }
};

const useMemberAvailability = () => {
  const user = useMaybeAuthenticatedUser();
  const query = useChromeQuery({
    ...aiAvailabilityOptions({
      organizationId: user?.activeOrganizationId ?? "",
      userId: user?.id ?? "",
    }),
    enabled: user !== null,
  });
  useQueryViewError(queryView(query), "useMemberComputer:query");
  return query;
};

/**
 * What the server knows of the member's own computers, for work it hands them
 * itself; undefined until it is read. An action asks by its kind instead.
 */
export const useMemberComputer = ():
  ComputerAIAvailability["status"] | undefined =>
  useMemberAvailability().data?.computer.status;

/**
 * When the server last said, with what every page reads, that the member's
 * computer writes a law suggestion; null while the last answer does not say so.
 */
export const useLawSuggestionRunSaidAt = (): number | null => {
  const { data, dataUpdatedAt } = useMemberAvailability();
  return data?.lawSuggestionRun === "running" ? dataUpdatedAt : null;
};

/**
 * Renders `children` only where `CapabilityAction` renders `action`. Chrome
 * that belongs to the action but sits outside its render function (a
 * separator before it) is rendered through this, so it never outlives the
 * action and reads capabilities only where the action does.
 */
export const CapabilityActionChrome = ({
  action,
  children,
}: {
  action: ActionDescriptor;
  children: ReactElement;
}) =>
  createElement(
    renderCapabilityActionChromeContent,
    {
      action,
      capabilities: useActionCapabilities(action),
    },
    children,
  );

function renderCapabilityActionChromeContent({
  action,
  capabilities,
  children,
}: {
  action: ActionDescriptor;
  capabilities: ActionCapabilities;
  children?: ReactElement;
}): ReactElement | null {
  const state =
    action.capability === null
      ? null
      : capabilities.capabilities[action.capability];
  if (state?.type === "pending") {
    return null;
  }
  return isCapabilityActionVisible(action, capabilities)
    ? (children ?? null)
    : null;
}

type CapabilityActionChildProps = {
  disabled?: boolean;
  "data-accessible-disabled"?: "";
  "aria-disabled"?: boolean;
  "aria-describedby"?: string;
  onClick?: (event: MouseEvent) => void;
  onKeyDown?: (event: KeyboardEvent) => void;
  onSelect?: () => void;
};
export const CapabilityAction = ({
  action,
  children,
  surface = "menu",
}: {
  action: ActionDescriptor;
  children: (props: CapabilityActionChildProps) => ReactElement;
  surface?: "menu" | "control";
}) => {
  const resolved = useActionCapabilities(action);
  const t = useTranslations();
  const reasonId = useId();
  const [explanationOpen, setExplanationOpen] = useState(false);
  const state =
    action.capability === null
      ? null
      : resolved.capabilities[action.capability];
  if (state === null || state.type === "available") {
    return children({});
  }
  if (state.type === "pending") {
    return null;
  }
  if (state.type === "error") {
    return null;
  }
  if (!isCapabilityActionVisible(action, resolved)) {
    return null;
  }
  const reason = t(
    surface === "control" &&
      action.capability === "deepl" &&
      state.reason === "deeplMissing"
      ? "capabilityActions.deeplPdfRequired"
      : CAPABILITY_REASON_KEYS[state.reason],
  );
  const unavailableControl = children({
    "aria-disabled": true,
    "aria-describedby": reasonId,
    "data-accessible-disabled": "",
    onClick: (event) => {
      event.preventDefault();
      event.stopPropagation();
      setExplanationOpen(true);
    },
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setExplanationOpen(true);
    },
    // Clear a handler installed before the capability props are spread.
    onSelect: () => undefined,
  });
  if (surface === "control") {
    return (
      <Popover onOpenChange={setExplanationOpen} open={explanationOpen}>
        <PopoverTrigger render={unavailableControl} />
        <span className="sr-only" id={reasonId}>
          {reason}
        </span>
        <PopoverPopup className="max-w-72" tooltipStyle>
          <div className="flex items-center gap-2">
            <span>{reason}</span>
            <a href={sanitizeHref(state.settingsLink)}>
              {t("capabilityActions.openSettings")}
            </a>
          </div>
        </PopoverPopup>
      </Popover>
    );
  }
  return (
    <>
      {children({
        disabled: true,
        "aria-disabled": true,
        "aria-describedby": reasonId,
        onClick: (event) => {
          event.preventDefault();
          event.stopPropagation();
        },
        // Clear a handler installed before the capability props are spread.
        onSelect: () => undefined,
      })}
      <div className="text-muted-foreground flex items-center gap-2 px-2 text-xs">
        <span id={reasonId}>{reason}</span>
      </div>
      <MenuItem
        aria-describedby={reasonId}
        render={<a href={sanitizeHref(state.settingsLink)} />}
      >
        {t("capabilityActions.openSettings")}
      </MenuItem>
    </>
  );
};
