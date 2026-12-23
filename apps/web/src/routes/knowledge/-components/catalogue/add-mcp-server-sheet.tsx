import { useId, useState } from "react";

import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useDialogFailure } from "@stll/ui/dialog-failure";
import type { DialogFailureTarget } from "@stll/ui/dialog-failure";
import { KeyRoundIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { stellaToast } from "@stll/ui/toast";

import { BlockingForm } from "@/components/blocking-form";
import { McpAuthorizationReview } from "@/components/mcp-authorization-review";
import { SecretInput } from "@/components/secret-input";
import { api, mcpConnectorConnection } from "@/lib/api";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { openMcpOAuthWindow } from "@/lib/mcp-oauth-channel";
import { resourceMutation } from "@/lib/workspace-realtime";

type CreatedConnector = {
  slug: string;
  authType: "none" | "bearer" | "oauth2";
};

type AddMcpServerSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
};

type WizardState =
  | { step: "url"; url: string }
  | {
      step: "confirmation";
      url: string;
      issuer: string;
      endpointOrigins: string[];
    }
  | { step: "token"; createdConnector: CreatedConnector; token: string };

type AddServerParams = {
  url: string;
  confirmedIssuer?: string;
  confirmedEndpointOrigins?: string[];
};

const initialWizard = (): WizardState => ({ step: "url", url: "" });

const invalidateMcpQueries = (
  queryClient: QueryClient,
  organizationId: string,
) => {
  detached(
    queryClient.invalidateQueries({
      queryKey: catalogueKeys.all(organizationId),
    }),
    "add-mcp-server-sheet.invalidate",
  );
  detached(
    queryClient.invalidateQueries({
      queryKey: knowledgeKeys.mcp.all(organizationId),
    }),
    "add-mcp-server-sheet.invalidate",
  );
};

export const AddMcpServerSheet = ({
  open,
  onOpenChange,
  organizationId,
}: AddMcpServerSheetProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const urlFormId = useId();
  const tokenFormId = useId();
  const failure = useDialogFailure();
  const [wizard, setWizard] = useState<WizardState>(initialWizard);

  const invalidate = () => invalidateMcpQueries(queryClient, organizationId);

  const close = () => {
    setWizard(initialWizard());
    onOpenChange(false);
  };

  const handleApiError = (error: unknown, dialog?: DialogFailureTarget) => {
    notifyUserError(error, t("knowledge.mcp.errorTitle"), {
      dialog,
      description: userErrorFromThrown(
        error,
        t("knowledge.mcp.errorDescription"),
      ),
    });
  };

  const connectMutationFn = resourceMutation({
    mutation: "connectMcpServer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (connector: CreatedConnector) => {
      const data = await mcpConnectorConnection.start(connector.slug);
      return { connector, data };
    },
  });
  const connectMutation = useMutation({
    mutationFn: connectMutationFn,
    // Creation already succeeded. Return to the updated catalogue instead of
    // offering another create, and report over the page.
    onError: (error) => {
      close();
      handleApiError(error);
    },
    onSuccess: ({ connector, data }) => {
      if (data.type === "bearer") {
        setWizard({ step: "token", createdConnector: connector, token: "" });
        return;
      }
      if (data.type === "oauth2") {
        const openStatus = openMcpOAuthWindow(data.authorizeUrl);
        if (openStatus === "invalid") {
          notifyUserProblem("mcp-setup", t("knowledge.mcp.errorTitle"), {
            description: t("knowledge.mcp.errorDescription"),
          });
          close();
          return;
        }
        invalidate();
        close();
        return;
      }
      stellaToast.add({
        title: t("knowledge.mcp.connectedToast"),
        type: "success",
      });
      invalidate();
      close();
    },
  });

  const addServerMutationFn = resourceMutation({
    mutation: "addMcpServer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (params: AddServerParams) => {
      const response = await api.mcp.connectors.post(params);
      return unwrapApiResponse(response);
    },
  });
  const addServerMutation = useIdempotentMutation({
    mutationFn: addServerMutationFn,
    onSuccess: async (data, { url }) => {
      switch (data.type) {
        case "confirmation_required":
          setWizard({
            step: "confirmation",
            url,
            issuer: data.issuer,
            endpointOrigins: data.endpointOrigins,
          });
          return;
        case "created":
          invalidate();
          connectMutation.mutate(data.connector);
          return;
        default:
          panic(data satisfies never);
      }
    },
    onError: (error) => handleApiError(error, failure),
  });

  const saveTokenMutationFn = resourceMutation({
    mutation: "saveMcpToken",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (payload: { connectorSlug: string; token: string }) => {
      const response = await api.mcp.connections.post({
        connectorSlug: payload.connectorSlug,
        token: payload.token,
      });
      return unwrapApiResponse(response);
    },
  });
  const saveTokenMutation = useIdempotentMutation({
    mutationFn: saveTokenMutationFn,
    onSuccess: () => {
      stellaToast.add({
        title: t("knowledge.mcp.connectedToast"),
        type: "success",
      });
      invalidate();
      close();
    },
    onError: (error) => handleApiError(error, failure),
  });

  const busy =
    connectMutation.isPending ||
    addServerMutation.isPending ||
    saveTokenMutation.isPending;

  const loader = busy ? (
    <Loader className="size-4" label={t("common.loading")} size="sm" />
  ) : null;

  const submitUrl = async () => {
    if (wizard.step !== "url") {
      return;
    }
    const trimmedUrl = wizard.url.trim();
    if (!trimmedUrl || busy) {
      return;
    }
    await addServerMutation.mutateAsync({ url: trimmedUrl });
  };

  const confirmAuthorization = () => {
    if (wizard.step !== "confirmation" || busy) {
      return;
    }
    addServerMutation.mutate({
      url: wizard.url,
      confirmedIssuer: wizard.issuer,
      confirmedEndpointOrigins: wizard.endpointOrigins,
    });
  };

  const submitToken = async () => {
    if (wizard.step !== "token") {
      return;
    }
    const trimmedToken = wizard.token.trim();
    if (!trimmedToken || busy) {
      return;
    }
    await saveTokenMutation.mutateAsync({
      connectorSlug: wizard.createdConnector.slug,
      token: trimmedToken,
    });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          if (!busy) {
            close();
          }
          return;
        }
        onOpenChange(next);
      }}
    >
      <SheetPopup
        failure={failure}
        className="w-full sm:max-w-[460px]"
        side="inline-end"
        closeLabel={t("common.close")}
      >
        <SheetHeader>
          <SheetTitle>{t("knowledge.mcp.addServerCardTitle")}</SheetTitle>
        </SheetHeader>
        <SheetPanel>
          {wizard.step === "url" && (
            <BlockingForm
              busy={busy}
              density="snug"
              id={urlFormId}
              onSubmit={submitUrl}
            >
              <Label htmlFor="mcp-url">{t("knowledge.mcp.urlLabel")}</Label>
              <Input
                autoComplete="url"
                autoFocus
                dir="ltr"
                id="mcp-url"
                inputMode="url"
                onChange={(event) =>
                  setWizard({ step: "url", url: event.target.value })
                }
                placeholder={t("knowledge.mcp.urlPlaceholder")}
                type="text"
                value={wizard.url}
              />
              <p className="text-muted-foreground text-xs">
                {t("knowledge.mcp.bearerTokenDescription")}
              </p>
            </BlockingForm>
          )}
          {wizard.step === "confirmation" && (
            <McpAuthorizationReview
              issuer={wizard.issuer}
              endpointOrigins={wizard.endpointOrigins}
            />
          )}
          {wizard.step === "token" && (
            <BlockingForm
              busy={busy}
              density="snug"
              id={tokenFormId}
              onSubmit={submitToken}
            >
              <Label htmlFor="mcp-token">{t("knowledge.mcp.tokenLabel")}</Label>
              <SecretInput
                autoComplete="off"
                autoFocus
                className="font-mono"
                id="mcp-token"
                onChange={(event) =>
                  setWizard((prev) =>
                    prev.step === "token"
                      ? { ...prev, token: event.target.value }
                      : prev,
                  )
                }
                placeholder={t("knowledge.mcp.tokenPlaceholder")}
                value={wizard.token}
              />
              <p className="text-muted-foreground text-xs">
                {t("knowledge.mcp.bearerTokenDescription")}
              </p>
            </BlockingForm>
          )}
        </SheetPanel>
        <SheetFooter>
          <Button
            disabled={busy}
            disabledReason={t("common.loading")}
            onClick={close}
            type="button"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
          {wizard.step === "url" && (
            <Button
              disabled={busy || !wizard.url.trim()}
              disabledReason={busy ? t("common.loading") : t("common.enterUrl")}
              form={urlFormId}
              type="submit"
            >
              {loader}
              {t("knowledge.mcp.addAndConnect")}
            </Button>
          )}
          {wizard.step === "confirmation" && (
            <Button
              disabled={busy}
              disabledReason={t("common.loading")}
              onClick={confirmAuthorization}
              type="button"
            >
              {loader}
              {t("common.approve")}
            </Button>
          )}
          {wizard.step === "token" && (
            <Button
              disabled={busy || !wizard.token.trim()}
              disabledReason={
                busy ? t("common.loading") : t("knowledge.mcp.enterToken")
              }
              form={tokenFormId}
              type="submit"
            >
              {loader ?? <KeyRoundIcon className="size-4" />}
              {t("knowledge.mcp.saveToken")}
            </Button>
          )}
        </SheetFooter>
      </SheetPopup>
    </Sheet>
  );
};
