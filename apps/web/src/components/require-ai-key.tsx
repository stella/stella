import type { PropsWithChildren } from "react";
import { createContext, use, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import {
  AI_PROVIDER_CONFIGURATION,
  resolveAIProviderSettings,
} from "@stll/api-contract/organization-ai-availability";
import { Button } from "@stll/ui/button";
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
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useRequiredRouteProvider } from "@/components/route-provider-scope/route-provider-scope";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { getAnalytics, useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { invalidateAIConfigurationCaches } from "@/lib/organization/ai-config-cache";
import {
  aiAvailabilityOptions,
  aiConfigOptions,
  aiDefaultsPreviewOptions,
  updateCachedAIAvailability,
} from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { PROVIDER_SCOPE } from "@/routes/-app-frame-scope";

type AIAvailabilityStatus = "pending" | "available" | "unavailable";

type AIAvailabilityContextValue = {
  availability: AIAvailabilityStatus;
  ensureAIAvailable: () => Promise<boolean>;
  openAIKeyDialog: () => void;
  openIfAIUnavailable: () => void;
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
const AIAvailabilityFeedbackContext = createContext(false);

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

const AIAvailabilityRoot = ({ children }: PropsWithChildren) => {
  const [open, setOpen] = useState(false);
  const t = useTranslations();
  const queryClient = useQueryClient();
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const availabilityOptions = aiAvailabilityOptions({
    organizationId: activeOrganizationId,
  });
  const dataQuery = useChromeQuery(availabilityOptions);
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "AIAvailabilityRoot:query");
  const { isFetching } = dataQuery;
  const data = dataView.type === "items" ? dataView.items : undefined;

  const openAIKeyDialog = () => {
    if (
      dataQuery.status === "success" &&
      data?.providerConfiguration === "allowed" &&
      data.unavailableReason !== "unreadable"
    ) {
      setOpen(true);
    }
  };

  const ensureAIAvailable = async () => {
    const availability = await queryClient
      .query({
        ...availabilityOptions,
        ...(dataQuery.status === "error" ? { staleTime: 0 } : {}),
      })
      .catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "AIAvailabilityRoot:failure",
          scope: { type: "handler", handlerId: "AIAvailabilityRoot:failure" },
        });
        return null;
      });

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

    if (availability.available) {
      return true;
    }

    if (availability.providerConfiguration === "allowed") {
      setOpen(true);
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

  const openIfAIUnavailable = () => {
    if (
      dataQuery.status === "success" &&
      data &&
      !data.available &&
      data.providerConfiguration === "allowed" &&
      data.unavailableReason !== "unreadable" &&
      !isFetching
    ) {
      setOpen(true);
    }
  };
  let aiUnavailable: AIUnavailableState | null = null;
  if (
    dataQuery.status === "error" ||
    data?.unavailableReason === "unreadable"
  ) {
    aiUnavailable = {
      type: "unavailable",
      retry: () => detached(dataQuery.refetch(), "ai-availability.retry"),
      retrying: isFetching,
    };
  } else if (
    dataQuery.status === "success" &&
    data &&
    !data.available &&
    !isFetching
  ) {
    aiUnavailable = {
      type: "configurationRequired",
      availability: data,
      retry: () => detached(dataQuery.refetch(), "ai-availability.retry"),
      retrying: isFetching,
    };
  }

  // Force-close the dialog whenever the availability query flips to available
  // (e.g. keys configured elsewhere and refetched). Adjust-state-during-render on
  // the availability transition rather than in an effect; `open` stays
  // independent user-controlled state the rest of the time.
  const isAvailable = data?.available;
  const [prevAvailable, setPrevAvailable] = useState(isAvailable);
  if (isAvailable !== prevAvailable) {
    setPrevAvailable(isAvailable);
    if (isAvailable) {
      setOpen(false);
    }
  }

  let availability: AIAvailabilityStatus = "unavailable";
  if (dataQuery.status === "pending") {
    availability = "pending";
  } else if (dataQuery.status === "success" && data?.available) {
    availability = "available";
  }

  const value = {
    availability,
    ensureAIAvailable,
    openAIKeyDialog,
    openIfAIUnavailable,
  };

  return (
    <AIAvailabilityContext value={value}>
      <AIUnavailableContext value={aiUnavailable}>
        {children}
        <AIKeyRequiredDialog
          onOpenChange={setOpen}
          open={open && aiUnavailable?.type !== "unavailable"}
        />
      </AIUnavailableContext>
    </AIAvailabilityContext>
  );
};

export const useAIKeyGate = () =>
  useRequiredRouteProvider({
    context: AIAvailabilityContext,
    scope: PROVIDER_SCOPE.ai,
    missingMessage: "useAIKeyGate must be used within AIAvailabilityProvider",
  });

export const useAISendBlockReason = () => {
  const t = useTranslations();
  const gate = use(AIAvailabilityContext);
  const state = use(AIUnavailableContext);
  if (gate?.availability === "pending") {
    return t("common.loading");
  }
  if (state === null) {
    return undefined;
  }
  switch (state.type) {
    case "unavailable":
      return t("chat.sendErrorProviderUnavailable");
    case "configurationRequired":
      return t(aiUnavailableMessageKey(state.availability));
    default:
      state satisfies never;
      return panic("Unhandled AI send availability state");
  }
};

export const AIUnavailableDialogTrigger = () => {
  const state = use(AIUnavailableContext);
  const feedbackAlreadyShown = use(AIAvailabilityFeedbackContext);
  const { openAIKeyDialog } = useAIKeyGate();
  const t = useTranslations();
  if (state === null || feedbackAlreadyShown) {
    return null;
  }
  switch (state.type) {
    case "unavailable":
      return (
        <div
          role="status"
          className="bg-muted text-muted-foreground flex shrink-0 items-center gap-3 rounded-md p-3 text-sm"
        >
          <p>{t("chat.sendErrorProviderUnavailable")}</p>
          <Button
            size="sm"
            variant="ghost"
            loading={state.retrying}
            onClick={state.retry}
          >
            {t("common.retry")}
          </Button>
        </div>
      );
    case "configurationRequired":
      return (
        <div
          role="status"
          className="bg-muted text-muted-foreground flex shrink-0 flex-wrap items-center gap-3 rounded-md p-3 text-sm"
        >
          <p>{t(aiUnavailableMessageKey(state.availability))}</p>
          {state.availability.providerConfiguration === "allowed" ? (
            <Button size="sm" variant="ghost" onClick={openAIKeyDialog}>
              {t("ai.keyRequired.cta")}
            </Button>
          ) : null}
          {/* Nothing a retry reads can change for a restricted account. */}
          {state.availability.providerConfiguration ===
          AI_PROVIDER_CONFIGURATION.accountRestricted ? null : (
            <Button
              size="sm"
              variant="ghost"
              loading={state.retrying}
              onClick={state.retry}
            >
              {t("common.retry")}
            </Button>
          )}
        </div>
      );
    default:
      state satisfies never;
      return panic("Unhandled AI availability feedback state");
  }
};

/**
 * Keep the route's composer and draft mounted in every availability state.
 * While availability is read, nothing is added above the page: the
 * composer's send control stays unavailable until it is known (each chat
 * surface passes `sendDisabled` while it is not "available"), so the wait
 * shows in the composer row and the page does not move when it ends.
 */
export const RequireAIKey = ({ children }: PropsWithChildren) => {
  const { availability } = useAIKeyGate();
  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col">
      {availability === "pending" ? null : <AIUnavailableDialogTrigger />}
      <AIAvailabilityFeedbackContext value={true}>
        {children}
      </AIAvailabilityFeedbackContext>
    </div>
  );
};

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

function aiUnavailableMessageKey(availability: OrganizationAIAvailability) {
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
  onOpenChange: (open: boolean) => void;
  open: boolean;
};

// A fresh, empty provider draft. No dependency on props/state, so it's built
// once at module scope instead of on every render/dialog-open.
const DEFAULT_PROVIDER_DRAFTS: ProviderCredentialDraft[] = [
  createProviderCredentialDraft(),
];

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
  const activeOrganizationId = useAuthenticatedUser().activeOrganizationId;
  const availabilityQuery = useChromeQuery(
    aiAvailabilityOptions({ organizationId: activeOrganizationId }),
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
  const [providers, setProviders] = useState<ProviderCredentialDraft[]>(
    DEFAULT_PROVIDER_DRAFTS,
  );
  const [roleModels, setRoleModels] = useState<RoleModelOverrides>({});

  const [initialProviders, setInitialProviders] = useState(
    DEFAULT_PROVIDER_DRAFTS,
  );
  const [initialRoleModels, setInitialRoleModels] =
    useState<RoleModelOverrides>({});

  // Re-syncs the provider/role-model form drafts from `config` when the
  // dialog opens (or when `configured` flips while it's open), deliberately
  // ignoring later `config` refetches so user edits survive. Storing
  // `lastOpen`/`lastConfigured` from the previous render and comparing
  // during render (rather than an effect) mirrors the exact dependency set
  // the effect used to react to; the inequality guard makes the render-time
  // setState calls loop-safe. A key-based remount cannot replace this
  // because the dialog is rendered in more than one place and remounting
  // would also reset mutation state and re-suspend the config query.
  const syncKey = `${String(open)}:${String(config?.configured)}`;
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey);
  if (prevSyncKey !== syncKey) {
    setPrevSyncKey(syncKey);

    if (open) {
      if (config?.configured) {
        const nextProviders = providerDraftsFromStoredProviders(
          config.providers,
        ).slice(0, 1);
        setProviders(nextProviders);
        setInitialProviders(nextProviders);
        setInitialRoleModels(
          roleOverridesFromStoredModels({
            overrideModels: config.overrideModels,
            providers: nextProviders,
          }),
        );
        setRoleModels(
          roleOverridesFromStoredModels({
            overrideModels: config.overrideModels,
            providers: nextProviders,
          }),
        );
      } else {
        const nextProviders = DEFAULT_PROVIDER_DRAFTS;
        setProviders(nextProviders);
        setInitialProviders(nextProviders);
        setInitialRoleModels({});
        setRoleModels({});
      }
    }
  }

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

  const saveMutation = useMutation({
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
        providers: serializeProviderDrafts(providers),
        overrideModels: serialized.overrides,
      });

      return unwrapApiResponse(response);
    },
    onSuccess: async (data) => {
      const savedProviders = providerDraftsFromStoredProviders(data.providers);
      queryClient.setQueryData(
        aiDefaultsPreviewOptions({
          organizationId: activeOrganizationId,
          providers: getProviderValues(savedProviders),
        }).queryKey,
        {
          defaultModels: projectDefaultRoleModels(data.defaultModels),
          providerDefaultModels: projectProviderDefaultRoleModels(
            data.providerDefaultModels,
          ),
        },
      );
      setProviders(savedProviders);
      queryClient.setQueryData(
        aiAvailabilityOptions({ organizationId: activeOrganizationId })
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
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AIKeyRequiredDialog:failure",
        scope: { type: "handler", handlerId: "AIKeyRequiredDialog:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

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
          dirty={
            JSON.stringify(providers) !== JSON.stringify(initialProviders) ||
            !haveSameRoleModelSelections({
              current: roleModels,
              baseline: initialRoleModels,
            })
          }
          onDiscard={() => {
            saveMutation.reset();
            setProviders(initialProviders);
            setRoleModels(initialRoleModels);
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
                compact
                disabled={saveMutation.isPending}
                onProvidersChange={(next) => {
                  saveMutation.reset();
                  updateProviders(next);
                }}
                providers={providers}
              />

              {defaultModels === null ? (
                <QueryViewFeedback view={defaultsView} />
              ) : (
                <AIConfigRoleModelPicker
                  compact
                  disabled={saveMutation.isPending}
                  onModelChange={(role, model) => {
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

              {saveMutation.isError && (
                <p className="text-destructive-foreground text-sm" role="alert">
                  {userErrorFromThrown(
                    saveMutation.error,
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
          <DialogClose render={<Button variant="ghost" />}>
            {tCommon("cancel")}
          </DialogClose>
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
            title={configRefusalKey === null ? undefined : t(configRefusalKey)}
          >
            {tOrganization("aiConfig.configure")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
