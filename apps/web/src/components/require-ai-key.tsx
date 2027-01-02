import type { PropsWithChildren } from "react";
import { createContext, use, useId, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type {
  AIActionKind,
  OrganizationAIAvailability,
} from "@stll/api-contract/organization-ai-availability";
import {
  AI_PROVIDER_CONFIGURATION,
  canRunAIAction,
  resolveAIProviderSettings,
} from "@stll/api-contract/organization-ai-availability";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useLatest } from "@stll/ui/effects";
import { stellaToast } from "@stll/ui/toast";

import { AIConfigProvidersEditor } from "@/components/ai-config-providers-editor";
import { AIConfigRoleModelPicker } from "@/components/ai-config-role-model-picker";
import {
  createProviderCredentialDraft,
  getProviderValues,
  hasUsableProviderDrafts,
  haveSameRoleModelSelections,
  projectDefaultRoleModels,
  projectProviderDefaultRoleModels,
  providerDraftsFromStoredProviders,
  rebaseAIConfigDrafts,
  retainRoleOverridesForProviders,
  roleModelsFromOverrideModels,
  roleOverridesFromStoredModels,
  serializeProviderDrafts,
  serializeRoleOverrides,
} from "@/components/ai-config-role-models.logic";
import type {
  ModelSelection,
  ProviderCredentialDraft,
  RoleModelOverrides,
  RoleValue,
} from "@/components/ai-config-role-models.logic";
import { AIProviderRefusal } from "@/components/ai-provider-refusal";
import {
  keyRefusalId,
  providerRefusalId,
  providerRefusalsFromThrown,
} from "@/components/ai-provider-refusal.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useRequiredRouteProvider } from "@/components/route-provider-scope/route-provider-scope";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { getAnalytics, useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import {
  useAuthenticatedUser,
  useMaybeAuthenticatedUser,
} from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  invalidateAIConfigurationCaches,
  isAIConfigConflict,
  readAIConfigAgain,
} from "@/lib/organization/ai-config-cache";
import {
  aiAvailabilityOptions,
  aiConfigOptions,
  aiDefaultsPreviewOptions,
  updateCachedAIAvailability,
} from "@/lib/organization/ai-config-queries";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { subscribeQueryCacheKey } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import { PROVIDER_SCOPE } from "@/routes/-app-frame-scope";

export type AIAvailabilityStatus = "pending" | "available" | "unavailable";

type AIAvailabilityContextValue = {
  availabilityOf: (actionKind: AIActionKind) => AIAvailabilityStatus;
  /** The member may start no AI work anywhere, their own computer included. */
  memberBarred: boolean;
  /** Whether the member may change the organization's AI settings. */
  mayChangeSettings: boolean;
  ensureAvailable: (actionKind: AIActionKind) => Promise<boolean>;
  openAIKeyDialog: (actionKind: AIActionKind) => void;
  /** Whether it opened: not while the answer is read, nor for a member who cannot connect. */
  openDialogUnlessAvailable: (actionKind: AIActionKind) => boolean;
};

const AIAvailabilityContext = createContext<AIAvailabilityContextValue | null>(
  null,
);
type AIUnavailableState =
  | {
      type: "configurationRequired";
      availability: OrganizationAIAvailability;
      retry: () => void;
      retrying: boolean;
    }
  | { type: "unavailable"; retry: () => void; retrying: boolean };

const AIUnavailableContext = createContext<AIUnavailableState | null>(null);

/** How long a press waits for a newer answer before the known one decides. */
const ASK_AGAIN_LIMIT_MS = 3000;

/**
 * Provides the AI key gate. Idempotent: under an existing provider it renders
 * its children as they are, so a surface that needs the gate can mount one
 * itself without a second availability read or a second dialog. Every surface
 * that calls `useAIKeyGate` must be able to reach one from any route it can be
 * rendered on, the public law readers and their inspector views included.
 */
export const AIAvailabilityProvider = ({
  children,
}: PropsWithChildren): React.ReactNode => {
  const outer = use(AIAvailabilityContext);
  if (outer !== null) {
    return children;
  }
  return <AIAvailabilityRoot>{children}</AIAvailabilityRoot>;
};

/**
 * An answer closes the dialog only while it asks for a provider. Once the
 * member has entered something it names no action, so no answer can close it:
 * the member does, or their save.
 */
type KeyDialog =
  | { type: "closed" }
  | { type: "asking"; actionKind: AIActionKind }
  | { type: "editing" };

const AIAvailabilityRoot = ({ children }: PropsWithChildren) => {
  const [keyDialog, setKeyDialog] = useState<KeyDialog>({ type: "closed" });
  const askForKey = (actionKind: AIActionKind) =>
    setKeyDialog((current) =>
      current.type === "editing" ? current : { type: "asking", actionKind },
    );
  const t = useTranslations();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const availabilityOptions = aiAvailabilityOptions({
    organizationId: activeOrganizationId,
    userId,
  });
  const dataQuery = useChromeQuery(availabilityOptions);
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "AIAvailabilityRoot:query");
  const { isFetching } = dataQuery;
  const data = dataView.type === "items" ? dataView.items : undefined;
  // A failed read takes back a "yes" but not a "no": the reason already given
  // stands, and so does the way to change it.
  const answer =
    dataQuery.status === "success" || data?.available === false
      ? data
      : undefined;
  const mayConnectProvider =
    answer?.providerConfiguration === "allowed" &&
    answer.unavailableReason !== "unreadable";

  // A first read made again after a failure is no longer "not known yet": the
  // page keeps saying that the read failed until it ends.
  const isFirstRead = dataQuery.status === "pending" && !dataQuery.isFetched;

  const openAIKeyDialog = (actionKind: AIActionKind) => {
    if (mayConnectProvider) {
      askForKey(actionKind);
    }
  };

  const availabilityOf = (actionKind: AIActionKind): AIAvailabilityStatus => {
    if (isFirstRead) {
      return "pending";
    }
    return dataQuery.status === "success" &&
      data !== undefined &&
      canRunAIAction(data, actionKind)
      ? "available"
      : "unavailable";
  };

  const reportFailedRead = (error: unknown) => {
    getAnalytics().captureError(error, {
      fingerprintKey: "AIAvailabilityRoot:failure",
      scope: { type: "handler", handlerId: "AIAvailabilityRoot:failure" },
    });
  };

  const isReadFailing = () => {
    const state = queryClient.getQueryState(availabilityOptions.queryKey);
    return (
      state !== undefined &&
      (state.fetchFailureCount > 0 ||
        state.errorUpdatedAt > state.dataUpdatedAt)
    );
  };

  // A press asks again before it refuses: the member may have just opened
  // stella desktop or signed in there. The first failed read decides it, and
  // so does one that failed before: what is known to be missing stands, and
  // nothing else is known. The read goes on behind the answer, so the page
  // follows once it succeeds.
  const readForPress = async (
    actionKind: AIActionKind,
  ): Promise<OrganizationAIAvailability | null> => {
    const known = queryClient.getQueryData(availabilityOptions.queryKey);
    const missing =
      known !== undefined && !canRunAIAction(known, actionKind) ? known : null;
    const decided = Promise.withResolvers<OrganizationAIAvailability | null>();
    const decideIfFailing = () => {
      if (isReadFailing()) {
        decided.resolve(missing);
      }
    };
    decideIfFailing();
    const unsubscribe = subscribeQueryCacheKey({
      queryClient,
      queryKey: availabilityOptions.queryKey,
      onStoreChange: decideIfFailing,
    });
    const limit =
      missing === null
        ? undefined
        : setTimeout(() => decided.resolve(missing), ASK_AGAIN_LIMIT_MS);
    const newer = queryClient
      .query({
        ...availabilityOptions,
        ...(missing === null ? {} : { staleTime: 0 }),
      })
      .catch((error: unknown) => {
        reportFailedRead(error);
        return missing;
      });
    return await Promise.race([decided.promise, newer]).finally(() => {
      clearTimeout(limit);
      unsubscribe();
    });
  };

  const ensureAvailable = async (actionKind: AIActionKind) => {
    const availability = await readForPress(actionKind);
    if (availability !== null && canRunAIAction(availability, actionKind)) {
      return true;
    }

    const settingsResolution = resolveAIProviderSettings({
      orgConfigured: availability?.orgConfigured ?? false,
      providerConfiguration:
        availability?.providerConfiguration ?? "permission_required",
      readStatus:
        availability === null || availability.unavailableReason === "unreadable"
          ? "unavailable"
          : "ready",
    });
    switch (settingsResolution.type) {
      case "unavailable":
        stellaToast.add({
          title: t("chat.sendErrorProviderUnavailable"),
          type: "info",
        });
        return false;
      case "orgSettings":
      case "defaultProvider":
        break;
      default:
        settingsResolution satisfies never;
        return panic("Unhandled AI provider settings resolution");
    }
    if (availability === null) {
      return panic("Available provider settings have no availability response");
    }

    if (availability.providerConfiguration === "allowed") {
      askForKey(actionKind);
      return false;
    }
    // This member cannot connect a provider, so the action they triggered
    // stops here; say why instead of doing nothing.
    stellaToast.add({
      title: t(aiUnavailableMessageKey(availability)),
      type: "info",
    });
    return false;
  };

  const openDialogUnlessAvailable = (actionKind: AIActionKind) => {
    if (
      !mayConnectProvider ||
      isFetching ||
      canRunAIAction(answer, actionKind)
    ) {
      return false;
    }
    askForKey(actionKind);
    return true;
  };
  let aiUnavailable: AIUnavailableState | null = null;
  if (
    answer === undefined
      ? !isFirstRead
      : answer.unavailableReason === "unreadable"
  ) {
    aiUnavailable = {
      type: "unavailable",
      retry: () => detached(dataQuery.refetch(), "ai-availability.retry"),
      retrying: isFetching,
    };
  } else if (answer !== undefined && !answer.available) {
    aiUnavailable = {
      type: "configurationRequired",
      availability: answer,
      retry: () => detached(dataQuery.refetch(), "ai-availability.retry"),
      retrying: isFetching,
    };
  }

  // Close the dialog once its action can run: a key was saved elsewhere, or the
  // member's computer took over, perhaps in an answer that came after the press
  // was decided. Adjusted during render on that change, not in an effect, and
  // not derived: a later "no" must not bring the dialog back.
  const isSolved =
    keyDialog.type === "asking" &&
    data !== undefined &&
    canRunAIAction(data, keyDialog.actionKind);
  const [wasSolved, setWasSolved] = useState(isSolved);
  if (isSolved !== wasSolved) {
    setWasSolved(isSolved);
    if (isSolved) {
      setKeyDialog({ type: "closed" });
    }
  }

  const value = {
    availabilityOf,
    memberBarred: data?.computer.status === "not_permitted",
    mayChangeSettings: answer?.providerConfiguration === "allowed",
    ensureAvailable,
    openAIKeyDialog,
    openDialogUnlessAvailable,
  };

  return (
    <AIAvailabilityContext value={value}>
      <AIUnavailableContext value={aiUnavailable}>
        {children}
        <AIKeyRequiredDialog
          onOpenChange={(next) => {
            if (!next) {
              setKeyDialog({ type: "closed" });
            }
          }}
          onEdit={() => setKeyDialog({ type: "editing" })}
          open={
            keyDialog.type === "editing" ||
            (keyDialog.type === "asking" &&
              aiUnavailable?.type !== "unavailable")
          }
        />
      </AIUnavailableContext>
    </AIAvailabilityContext>
  );
};

/**
 * The gate of one AI action. It names its kind because the member's computer
 * runs some kinds without a cloud model.
 */
export const useAIKeyGate = (actionKind: AIActionKind) => {
  const gate = useRequiredRouteProvider({
    context: AIAvailabilityContext,
    scope: PROVIDER_SCOPE.ai,
    missingMessage: "useAIKeyGate must be used within AIAvailabilityProvider",
  });
  return {
    availability: gate.availabilityOf(actionKind),
    memberBarred: gate.memberBarred,
    ensureAIAvailable: async () => await gate.ensureAvailable(actionKind),
    openAIKeyDialog: () => gate.openAIKeyDialog(actionKind),
    openIfAIUnavailable: () => gate.openDialogUnlessAvailable(actionKind),
  };
};

/**
 * Whether the member may change the organization's AI settings; not where no
 * gate is mounted, as on a page anyone can open.
 */
export const useMayChangeAISettings = (): boolean =>
  use(AIAvailabilityContext)?.mayChangeSettings ?? false;

/**
 * What the server last said, with what every page reads, of a law suggestion
 * on the member's computer, and when; `run` is undefined where it did not say.
 */
export const useLawSuggestionRunSaid = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const query = useChromeQuery(
    aiAvailabilityOptions({ organizationId: activeOrganizationId, userId }),
  );
  const view = queryView(query);
  useQueryViewError(view, "useLawSuggestionRunSaid:query");
  return {
    run: view.type === "items" ? view.items.lawSuggestionRun : undefined,
    at: query.dataUpdatedAt,
  };
};

/** The shell owns the read. Only attribute usage to an organization key
 * when the member's current cloud configuration confirms it. */
export const useOrganizationModelKey = (organizationId: string) => {
  const user = useMaybeAuthenticatedUser();
  const view = queryView(
    useChromeQuery({
      ...aiAvailabilityOptions({ organizationId, userId: user?.id ?? "" }),
      enabled: false,
    }),
  );
  return (
    user?.activeOrganizationId === organizationId &&
    view.type === "items" &&
    view.items.available &&
    view.items.orgConfigured &&
    !view.items.mockAnswers
  );
};

/** What keeps a cloud model from answering, for a surface that explains it. */
export const useAIUnavailableState = () => use(AIUnavailableContext);

// Credentials are missing: name who can add them. Asking someone who cannot
// leaves them with an instruction they have no way to follow.
const missingCredentialsMessageKey = (
  providerConfiguration: OrganizationAIAvailability["providerConfiguration"],
) => {
  switch (providerConfiguration) {
    case AI_PROVIDER_CONFIGURATION.allowed:
      return "ai.keyRequired.description" as const;
    case AI_PROVIDER_CONFIGURATION.permissionRequired:
      return "ai.keyRequired.permissionRequired" as const;
    case AI_PROVIDER_CONFIGURATION.accountRestricted:
      return "ai.keyRequired.accountFeaturesUnavailable" as const;
    default:
      providerConfiguration satisfies never;
      return panic("Unhandled AI provider configuration");
  }
};

export function aiUnavailableMessageKey(
  availability: OrganizationAIAvailability,
) {
  switch (availability.unavailableReason) {
    case "member_assignment_required":
      return "ai.keyRequired.seatRequired" as const;
    case "unreadable":
      return "ai.keyRequired.configUnreadable" as const;
    case "own_key_required":
    case "provider_not_configured":
      return missingCredentialsMessageKey(availability.providerConfiguration);
    case null:
      return panic("Available AI rendered an unavailable message");
    default:
      availability.unavailableReason satisfies never;
      return panic("Unhandled AI unavailable reason");
  }
}

const ACCOUNT_ACCESS_UNAVAILABLE_CODE = "account_access_unavailable";
const FORBIDDEN_STATUS = 403;

// The server refused the config read for this principal: say which refusal.
// Any other failure is transient and keeps the shared retry feedback.
const configRefusalMessageKey = (error: unknown) => {
  if (!APIError.is(error) || error.status !== FORBIDDEN_STATUS) {
    return null;
  }
  return error.code === ACCOUNT_ACCESS_UNAVAILABLE_CODE
    ? ("ai.keyRequired.accountRestricted" as const)
    : ("ai.keyRequired.permissionRequired" as const);
};

type AIKeyRequiredDialogProps = {
  /** The member entered something they would lose if the dialog closed. */
  onEdit: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};

// A fresh, empty provider draft. No dependency on props/state, so it's built
// once at module scope instead of on every render/dialog-open.
const DEFAULT_PROVIDER_DRAFTS: ProviderCredentialDraft[] = [
  createProviderCredentialDraft(),
];

type StoredDrafts = {
  revision: string;
  providers: ProviderCredentialDraft[];
  roleModels: RoleModelOverrides;
};

const BLANK_DRAFTS: StoredDrafts = {
  revision: ABSENT_AI_CONFIG_REVISION,
  providers: DEFAULT_PROVIDER_DRAFTS,
  roleModels: {},
};

/** Every stored provider: a save replaces the whole list. */
const storedDrafts = (
  config: OrganizationAIConfig | undefined,
): StoredDrafts => {
  if (config?.configured !== true) {
    return BLANK_DRAFTS;
  }
  const providers = providerDraftsFromStoredProviders(config.providers);
  return {
    revision: config.revision,
    providers,
    roleModels: roleOverridesFromStoredModels({
      overrideModels: config.overrideModels,
      providers,
    }),
  };
};

type UseDialogDraftsOptions = {
  config: OrganizationAIConfig | undefined;
  open: boolean;
};

/** What the dialog edits, and the stored configuration it started from. */
const useDialogDrafts = ({ config, open }: UseDialogDraftsOptions) => {
  const [providers, setProviders] = useState<ProviderCredentialDraft[]>(
    DEFAULT_PROVIDER_DRAFTS,
  );
  const [roleModels, setRoleModels] = useState<RoleModelOverrides>({});

  // What the drafts above started from; a save names it.
  const [base, setBase] = useState<StoredDrafts>(BLANK_DRAFTS);
  const [baseSource, setBaseSource] = useState<"blank" | "read">("blank");

  const isDirty =
    JSON.stringify(providers) !== JSON.stringify(base.providers) ||
    !haveSameRoleModelSelections({
      current: roleModels,
      baseline: base.roleModels,
    });

  const rebaseOnto = (latest: OrganizationAIConfig) => {
    const stored = storedDrafts(latest);
    const rebased = rebaseAIConfigDrafts({
      base,
      current: { providers, roleModels },
      // The blank row of an organization without a provider is not stored.
      stored: latest.configured ? stored : { ...stored, providers: [] },
    });
    setBase(stored);
    setProviders(
      rebased.providers.length > 0
        ? rebased.providers
        : DEFAULT_PROVIDER_DRAFTS,
    );
    setRoleModels(rebased.roleModels);
  };

  // Re-syncs the drafts from `config` when the dialog opens, or when
  // `configured` flips while it is open and nothing is entered. Later
  // `config` refetches are ignored, so edits survive. The previous key is
  // compared during render rather than in an effect; the inequality guard
  // keeps the render-time setState calls loop-safe. A key-based remount cannot
  // replace this: the dialog is rendered in more than one place, and
  // remounting would also reset the mutation and suspend the config query.
  const syncKey = `${String(open)}:${String(config?.configured)}`;
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey);
  const [wasOpen, setWasOpen] = useState(open);
  if (prevSyncKey !== syncKey) {
    setPrevSyncKey(syncKey);
    setWasOpen(open);

    if (open && !(wasOpen && isDirty)) {
      const stored = storedDrafts(config);
      setBase(stored);
      setProviders(stored.providers);
      setRoleModels(stored.roleModels);
      setBaseSource(config === undefined ? "blank" : "read");
    } else if (open && baseSource === "blank" && config !== undefined) {
      // Entered before the first read: what it answers is the start of these
      // edits, not a change made since.
      setBaseSource("read");
      if (config.configured) {
        rebaseOnto(config);
      }
    }
  }

  return {
    base,
    isDirty,
    providers,
    rebaseOnto,
    roleModels,
    setProviders,
    setRoleModels,
  };
};

type AiConfigDisabledReasonOptions = {
  configStatus: "pending" | "error" | "success";
  defaultsStatus: "pending" | "error" | "empty" | "items";
  tCommon: (key: "loading") => string;
  t: (key: "ai.keyRequired.configUnreadable") => string;
  tOrganization: (key: "aiConfig.selectModelForEachRole") => string;
};

const aiConfigDisabledReason = ({
  configStatus,
  defaultsStatus,
  tCommon,
  t,
  tOrganization,
}: AiConfigDisabledReasonOptions) => {
  if (configStatus === "pending" || defaultsStatus === "pending") {
    return tCommon("loading");
  }
  if (configStatus === "error" || defaultsStatus === "error") {
    return t("ai.keyRequired.configUnreadable");
  }
  return tOrganization("aiConfig.selectModelForEachRole");
};

export const AIKeyRequiredDialog = ({
  onEdit,
  onOpenChange,
  open,
}: AIKeyRequiredDialogProps) => {
  const t = useTranslations();
  const tCommon = useTranslations("common");
  const tOrganization = useTranslations("organization");
  const tErrors = useTranslations("errors");
  const tSuccess = useTranslations("success");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const availabilityQuery = useChromeQuery(
    aiAvailabilityOptions({ organizationId: activeOrganizationId, userId }),
  );
  const availabilityView = queryView(availabilityQuery);
  useQueryViewError(availabilityView, "AIKeyRequiredDialog:availability-query");
  const mayConfigure =
    availabilityView.type === "items" &&
    availabilityView.items.providerConfiguration === "allowed";
  const configQuery = useChromeQuery({
    ...aiConfigOptions({ organizationId: activeOrganizationId }),
    enabled: open && mayConfigure,
  });
  const configView = queryView(configQuery);
  useQueryViewError(configView, "AIKeyRequiredDialog:query");
  const configRefusalKey =
    configView.type === "error"
      ? configRefusalMessageKey(configView.error)
      : null;
  const config = configView.type === "items" ? configView.items : undefined;
  const {
    base,
    isDirty,
    providers,
    rebaseOnto,
    roleModels,
    setProviders,
    setRoleModels,
  } = useDialogDrafts({ config, open });

  const updateProviders = (nextProviders: ProviderCredentialDraft[]) => {
    setProviders(nextProviders);
    setRoleModels((prev) =>
      retainRoleOverridesForProviders({
        providers: nextProviders,
        overrides: prev,
      }),
    );
  };

  const setRoleModel = (role: RoleValue, model: ModelSelection | null) => {
    setRoleModels((prev) => ({
      ...prev,
      [role]: model,
    }));
  };

  const saveAIConfig = resourceMutation({
    mutation: "updateOrganizationAIConfig",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async () => {
      const serialized = serializeRoleOverrides({
        providers,
        overrides: roleModels,
      });
      if (serialized.kind === "invalid") {
        // The Configure button is disabled when `canSave` is false, which
        // checks the same serialization invariant.
        // The inline message at the field below renders the translated text.
        panic("ai-config save fired with no valid override models");
      }

      const response = await api["organization-settings"]["ai-config"].post({
        revision: base.revision,
        providers: serializeProviderDrafts(providers),
        overrideModels: serialized.overrides,
      });

      return unwrapApiResponse(response);
    },
  });
  const latestOpen = useLatest(open);
  // Whether a refused save's edits now sit on the configuration stored since.
  const [afterRefusal, setAfterRefusal] = useState<
    { type: "merged" } | { type: "unread"; error: unknown }
  >({ type: "merged" });
  const saveMutation = useMutation({
    mutationFn: saveAIConfig,
    onSuccess: async (data) => {
      const savedProviders = providerDraftsFromStoredProviders(data.providers);
      setProviders(savedProviders);
      queryClient.setQueryData(
        aiAvailabilityOptions({ organizationId: activeOrganizationId, userId })
          .queryKey,
        (current) =>
          updateCachedAIAvailability({
            current,
            ...(config === undefined
              ? {}
              : { instanceProvisioned: config.instanceProvisioned }),
            orgConfigured: true,
          }),
      );
      await invalidateAIConfigurationCaches(queryClient, activeOrganizationId);
      stellaToast.add({
        title: tSuccess("aiConfigUpdated"),
        type: "success",
      });
      onOpenChange(false);
    },
    onError: async (error) => {
      if (isAIConfigConflict(error)) {
        const latest = await readAIConfigAgain(
          queryClient,
          activeOrganizationId,
        );
        if (latest.isOk()) {
          rebaseOnto(latest.value);
        }
        setAfterRefusal(
          latest.isOk()
            ? { type: "merged" }
            : { type: "unread", error: latest.error },
        );
        return;
      }
      analytics.captureError(error, {
        fingerprintKey: "AIKeyRequiredDialog:failure",
        scope: { type: "handler", handlerId: "AIKeyRequiredDialog:failure" },
      });
      // The open dialog says it beside the fields; once closed, a toast does.
      notifyUserError(error, tErrors("actionFailed"), {
        showInPlace: () => latestOpen.current,
      });
    },
  });
  // The configuration query above reports why, unless it only waits for the
  // connection.
  const isUnread =
    isAIConfigConflict(saveMutation.error) && afterRefusal.type === "unread";
  const formId = useId();
  const refusals = providerRefusalsFromThrown(saveMutation.error);

  const providerValues = getProviderValues(providers);
  const storedProviderValues = config?.configured
    ? config.providers.map(({ provider }) => provider)
    : [];
  const defaultsQuery = useChromeQuery({
    ...aiDefaultsPreviewOptions({
      organizationId: activeOrganizationId,
      providers: providerValues,
    }),
    enabled: open && mayConfigure && configQuery.status === "success",
    ...(config !== undefined &&
    JSON.stringify(providerValues) === JSON.stringify(storedProviderValues)
      ? {
          initialData: {
            defaultModels: projectDefaultRoleModels(config.defaultModels),
            providerDefaultModels: projectProviderDefaultRoleModels(
              config.providerDefaultModels,
            ),
          },
        }
      : {}),
  });
  const defaultsView = queryView(defaultsQuery);
  useQueryViewError(defaultsView, "AIKeyRequiredDialog:defaults-query");
  const defaultModels =
    defaultsView.type === "items" ? defaultsView.items.defaultModels : null;
  const providerDefaultModels =
    defaultsView.type === "items"
      ? defaultsView.items.providerDefaultModels
      : [];
  const canSave =
    configQuery.status === "success" &&
    defaultModels !== null &&
    hasUsableProviderDrafts(providers) &&
    serializeRoleOverrides({ providers, overrides: roleModels }).kind ===
      "valid";

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-h-[calc(100dvh-2rem)] overflow-hidden sm:max-w-3xl">
        <DialogFormState
          dirty={isDirty}
          onDiscard={() => {
            saveMutation.reset();
            setProviders(base.providers);
            setRoleModels(base.roleModels);
          }}
        />
        <DialogHeader className="p-4 pb-1">
          <DialogTitle>{t("ai.keyRequired.title")}</DialogTitle>
          <DialogDescription>
            {t("ai.keyRequired.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-x-hidden overflow-y-auto px-4 pt-1 pb-3">
          {configRefusalKey !== null ? (
            <p className="text-muted-foreground text-sm">
              {t(configRefusalKey)}
            </p>
          ) : (
            <div className="grid gap-3">
              <QueryViewFeedback view={configView} />
              <AIConfigProvidersEditor
                disabled={saveMutation.isPending}
                onProvidersChange={(next) => {
                  onEdit();
                  saveMutation.reset();
                  updateProviders(next);
                }}
                providers={providers}
                refusalIdOf={(provider) =>
                  keyRefusalId({ formId, provider, refusals })
                }
              />
              {refusals.map((refusal) => (
                <AIProviderRefusal
                  id={providerRefusalId({ formId, provider: refusal.provider })}
                  key={refusal.provider}
                  {...refusal}
                />
              ))}

              {defaultModels === null ? (
                <QueryViewFeedback view={defaultsView} />
              ) : (
                <AIConfigRoleModelPicker
                  compact
                  disabled={saveMutation.isPending}
                  onModelChange={(role, model) => {
                    onEdit();
                    saveMutation.reset();
                    setRoleModel(role, model);
                  }}
                  providers={providers}
                  providerDefaultModels={providerDefaultModels}
                  roleModels={roleModelsFromOverrideModels({
                    overrideModels: roleModels,
                    providers,
                    defaultModels,
                  })}
                />
              )}

              {saveMutation.isError &&
                refusals.length === 0 &&
                !(isUnread && queryViewError(configView) !== undefined) && (
                  <p
                    className="text-destructive-foreground text-sm"
                    role="alert"
                  >
                    {isAIConfigConflict(saveMutation.error) && !isUnread
                      ? tOrganization("aiConfig.changedMeanwhile")
                      : userErrorFromThrown(
                          isUnread ? afterRefusal.error : saveMutation.error,
                          tErrors("actionFailed"),
                        )}
                  </p>
                )}
              {!canSave && (
                <p className="text-destructive-foreground text-xs">
                  {tOrganization("aiConfig.selectModelForEachRole")}
                </p>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="px-4 py-3">
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {tCommon("cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={!canSave}
                disabledReason={aiConfigDisabledReason({
                  configStatus: configQuery.status,
                  defaultsStatus: defaultsView.type,
                  tCommon,
                  t,
                  tOrganization,
                })}
                loading={saveMutation.isPending}
                onClick={() => saveMutation.mutate()}
                title={
                  configRefusalKey === null ? undefined : t(configRefusalKey)
                }
              >
                {tOrganization("aiConfig.configure")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
