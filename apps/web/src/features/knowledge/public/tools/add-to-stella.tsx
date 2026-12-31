import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { LoadedCatalogueEntry } from "@stll/catalogue";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { PlusIcon } from "@stll/ui/icons";
import { stellaToast } from "@stll/ui/toast";

import { controlledDialog, frameDialog } from "@/components/frame-dialog";
import { resolveAddToStellaState } from "@/features/knowledge/public/tools/add-to-stella.logic";
import type { AddToStellaState } from "@/features/knowledge/public/tools/add-to-stella.logic";
import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import type { TranslationKey } from "@/i18n/types";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { authClient, type Role } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { installCatalogueEntry } from "@/lib/catalogue-install";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { publicToolInstallPath } from "@/lib/knowledge/public-tools-path";
import {
  catalogueKeys,
  catalogueOptions,
} from "@/lib/knowledge/queries/catalogue";
import { queryView } from "@/lib/query-view.logic";
import {
  agentSkillsQueryRoot,
  mcpQueryRoot,
} from "@/lib/resource-query-roots.logic";
import { resourceMutation } from "@/lib/workspace-realtime";

const SignInDialog = frameDialog(async () => {
  const module = await import("@/components/auth/sign-in-dialog");
  return { default: module.SignInDialog };
}, controlledDialog("settings.menu.signIn"));

type InstallDisabledReasonOptions = {
  state: AddToStellaState;
  installing: boolean;
  checkingRole: boolean;
};

const installDisabledReasonKey = ({
  state,
  installing,
  checkingRole,
}: InstallDisabledReasonOptions) => {
  if (installing) {
    return "common.installing";
  }
  if (checkingRole) {
    return "common.loading";
  }
  switch (state.type) {
    case "checking":
      return "common.loading";
    case "catalogue-error":
      return "knowledge.catalogue.unavailable";
    case "forbidden":
      return "errors.api.forbidden";
    case "installed":
      return "publicTools.alreadyInstalled";
    case "missing-entry":
      return "publicTools.missingFromCatalogue";
    case "unavailable":
      return "publicTools.installUnavailable";
    case "install":
    case "role-error":
    case "sign-in":
      return undefined;
    default:
      state satisfies never;
      return panic("Unhandled catalogue install state");
  }
};

type AddToStellaProps = {
  entry: LoadedCatalogueEntry;
  displayName: string;
  installIntent: boolean;
  onClearInstallIntent: () => void;
};

/**
 * Client-only "Add to Stella" affordance. Logged out: opens the sign-in
 * dialog with a redirect back to this entry carrying `?install=1`.
 * Logged in with that intent (or returning after sign-in): opens a
 * confirmation dialog before installing, so a crafted `?install=1` link
 * can never install workspace-wide with zero clicks. A direct button
 * click is itself the confirmation and installs immediately. Never on the
 * SSR path — the page renders fully without a session.
 */
export const AddToStella = ({
  entry,
  displayName,
  installIntent,
  onClearInstallIntent,
}: AddToStellaProps) => {
  const t = useTranslations();
  const authStatus = useClientAuthStatus();
  const queryClient = useQueryClient();
  const [authRedirectTo, setAuthRedirectTo] = useState<string | null>(null);
  const organizationId = authStatus.isAuthenticated
    ? authStatus.user.activeOrganizationId
    : "";
  const userId = authStatus.isAuthenticated
    ? authStatus.user.id
    : SIGNED_OUT_QUERY_OWNER;
  const roleQuery = useQuery({
    ...roleOptions,
    enabled: authStatus.isAuthenticated,
  });
  const catalogueQuery = useQuery({
    ...catalogueOptions(organizationId, userId),
    enabled: authStatus.isAuthenticated,
  });
  const canInstall = resolveInstallPermission({
    authenticated: authStatus.isAuthenticated,
    isError: roleQuery.isError,
    role: roleQuery.data,
  });
  const state = resolveAddToStellaState({
    authStatus: authStatus.status,
    canInstall,
    entry,
    catalogue: queryView(catalogueQuery),
  });
  let buttonLabelKey: TranslationKey = "publicTools.addToStella";
  if (state.type === "forbidden") {
    buttonLabelKey = "errors.api.forbidden";
  } else if (state.type === "role-error") {
    buttonLabelKey = "common.retry";
  } else if (state.type === "installed") {
    buttonLabelKey = "catalogue.installedShort";
  } else if (
    state.type === "unavailable" ||
    state.type === "catalogue-error" ||
    state.type === "missing-entry"
  ) {
    buttonLabelKey = "catalogue.unavailable";
  }

  const submit = useIdempotentSubmit();
  const mutation = useMutation({
    mutationFn: resourceMutation({
      mutation: "installCatalogueEntry",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () =>
        await submit.run({
          operation: "catalogue.install",
          body: { kind: entry.kind, slug: entry.slug },
          send: async (_body, replay) =>
            await installCatalogueEntry(entry, replay),
        }),
    }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: catalogueKeys.all(organizationId),
        }),
        queryClient.invalidateQueries({ queryKey: mcpQueryRoot() }),
        queryClient.invalidateQueries({ queryKey: agentSkillsQueryRoot() }),
      ]);
      stellaToast.add({
        title: t("catalogue.installed", { name: displayName }),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("catalogue.installFailed"));
    },
  });

  const runInstall = () => {
    if (mutation.isPending) {
      return;
    }
    mutation.mutate();
  };

  const disabledReasonKey = installDisabledReasonKey({
    state,
    installing: mutation.isPending,
    checkingRole: roleQuery.isFetching,
  });

  const handleClick = () => {
    if (state.type === "role-error") {
      detached(roleQuery.refetch(), "add-to-stella.refetch");
      return;
    }
    if (state.type === "install") {
      runInstall();
      return;
    }
    if (state.type !== "sign-in") {
      return;
    }
    setAuthRedirectTo(publicToolInstallPath(entry.slug));
  };

  // Confirm, then clear the `install` intent from the URL (replace:true) so
  // it cannot re-fire on refresh or back navigation.
  const confirmInstall = () => {
    runInstall();
    onClearInstallIntent();
  };

  return (
    <>
      <Button
        disabled={disabledReasonKey !== undefined}
        disabledReason={
          disabledReasonKey === undefined ? undefined : t(disabledReasonKey)
        }
        onClick={handleClick}
        type="button"
      >
        <PlusIcon className="size-4" />
        {t(buttonLabelKey)}
      </Button>

      {/* Renders only once the session resolves to authenticated with a
          pending intent. It never installs on its own: it asks first, and
          both confirm and cancel strip the `install` param from the URL. */}
      {state.type === "install" && installIntent && (
        <InstallConfirmDialog
          entry={entry}
          isPending={mutation.isPending}
          name={displayName}
          onCancel={onClearInstallIntent}
          onConfirm={confirmInstall}
        />
      )}

      {authRedirectTo !== null && (
        <SignInDialog
          onOpenChange={(open) => {
            if (!open) {
              setAuthRedirectTo(null);
            }
          }}
          open
          redirectTo={authRedirectTo}
        />
      )}
    </>
  );
};

type ResolveInstallPermissionOptions = {
  authenticated: boolean;
  isError: boolean;
  role: Role | undefined;
};

const resolveInstallPermission = ({
  authenticated,
  isError,
  role,
}: ResolveInstallPermissionOptions): boolean | "error" | undefined => {
  if (!authenticated) {
    return undefined;
  }
  if (isError) {
    return "error";
  }
  if (role === undefined) {
    return undefined;
  }
  return authClient.organization.checkRolePermission({
    role,
    permissions: { organizationSettings: ["update"] },
  });
};

type InstallConfirmDialogProps = {
  entry: LoadedCatalogueEntry;
  name: string;
  isPending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

const InstallConfirmDialog = ({
  entry,
  name,
  isPending,
  onConfirm,
  onCancel,
}: InstallConfirmDialogProps) => {
  const t = useTranslations();

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      onCancel();
    }
  };

  return (
    <AlertDialog onOpenChange={handleOpenChange} open>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("publicTools.installConfirm.title", { name })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            <InstallConfirmBody kind={entry.kind} name={name} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </AlertDialogClose>
            }
            main={
              <Button
                disabled={isPending}
                disabledReason={t("common.installing")}
                onClick={onConfirm}
                type="button"
              >
                {t("publicTools.addToStella")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

const InstallConfirmBody = ({
  kind,
  name,
}: {
  kind: LoadedCatalogueEntry["kind"];
  name: string;
}) => {
  const t = useTranslations();

  if (kind === "mcp") {
    return t("publicTools.installConfirm.mcpBody", { name });
  }
  if (kind === "native-tool") {
    return t("publicTools.installConfirm.nativeToolBody", { name });
  }
  return t("publicTools.installConfirm.skillBody", { name });
};
