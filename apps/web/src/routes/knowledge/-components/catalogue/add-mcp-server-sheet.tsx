import { useId, useState } from "react";

import {
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { catalogueKeys } from "@/lib/knowledge/queries/catalogue";
import { openMcpOAuthWindow } from "@/lib/mcp-oauth-channel";
import { resourceMutation } from "@/lib/workspace-realtime";

type CreatedConnector = {
  slug: string;
  authType: "none" | "bearer" | "oauth2";
};

type AddMcpServerSheetProps = {
  /** A service the organization already added, whose token the viewer enters;
   *  without it the sheet adds a new one. */
  connector?: { displayName: string; slug: string } | undefined;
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
  | { step: "token"; connectorSlug: string; token: string };

type AddServerParams = {
  url: string;
  confirmedIssuer?: string;
  confirmedEndpointOrigins?: string[];
};

const initialWizard = (connectorSlug: string | undefined): WizardState =>
  connectorSlug === undefined
    ? { step: "url", url: "" }
    : { step: "token", connectorSlug, token: "" };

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

/** The service being connected, or that a new one is being added. */
const ServiceTitle = ({ name }: { name: string | undefined }) => {
  const t = useTranslations();
  return name === undefined ? (
    t("knowledge.mcp.addServerCardTitle")
  ) : (
    <BidiText>{name}</BidiText>
  );
};

export const AddMcpServerSheet = ({
  connector: addedConnector,
  open,
  onOpenChange,
  organizationId,
}: AddMcpServerSheetProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const urlFormId = useId();
  const tokenFormId = useId();
  const [wizard, setWizard] = useState<WizardState>(() =>
    initialWizard(addedConnector?.slug),
  );

  const invalidate = () => invalidateMcpQueries(queryClient, organizationId);

  const close = () => {
    setWizard(initialWizard(addedConnector?.slug));
    onOpenChange(false);
  };

  const handleApiError = (error: unknown) => {
    notifyUserError(error, t("knowledge.mcp.errorTitle"), {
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
    // offering another create. The awaiting mutation reports the error.
    onError: close,
    onSuccess: ({ connector, data }) => {
      if (data.type === "bearer") {
        setWizard({
          step: "token",
          connectorSlug: connector.slug,
          token: "",
        });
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
  const addServerMutation = useMutation({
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
          await connectMutation.mutateAsync(data.connector);
          return;
        default:
          panic(data satisfies never);
      }
    },
    onError: handleApiError,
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
  const saveTokenMutation = useMutation({
    mutationFn: saveTokenMutationFn,
    onSuccess: () => {
      stellaToast.add({
        title: t("knowledge.mcp.connectedToast"),
        type: "success",
      });
      invalidate();
      close();
    },
    onError: handleApiError,
  });

  const busy =
    connectMutation.isPending ||
    addServerMutation.isPending ||
    saveTokenMutation.isPending;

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
      connectorSlug: wizard.connectorSlug,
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
        className="w-full sm:max-w-[460px]"
        side="inline-end"
        closeLabel={t("common.close")}
      >
        <SheetHeader>
          <SheetTitle>
            <ServiceTitle name={addedConnector?.displayName} />
          </SheetTitle>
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
        <ConnectionActions
          busy={busy}
          close={close}
          confirmAuthorization={confirmAuthorization}
          hasInput={Boolean(
            wizard.step === "token" ? wizard.token.trim() : wizard.url.trim(),
          )}
          step={wizard.step}
          tokenFormId={tokenFormId}
          urlFormId={urlFormId}
        />
      </SheetPopup>
    </Sheet>
  );
};

const ConnectionActions = ({
  busy,
  close,
  confirmAuthorization,
  hasInput,
  step,
  tokenFormId,
  urlFormId,
}: {
  busy: boolean;
  close: () => void;
  confirmAuthorization: () => void;
  hasInput: boolean;
  step: WizardState["step"];
  tokenFormId: string;
  urlFormId: string;
}) => {
  const t = useTranslations();
  const loader = busy ? (
    <Loader className="size-4" label={t("common.loading")} size="sm" />
  ) : null;

  return (
    <SheetFooter>
      <DecisionBar
        footer
        cancel={
          <Button
            disabled={busy}
            disabledReason={t("common.loading")}
            onClick={close}
            type="button"
            variant="outline"
          >
            {t("common.cancel")}
          </Button>
        }
        main={
          (step === "url" ? (
            <Button
              key="url"
              disabled={busy || !hasInput}
              disabledReason={busy ? t("common.loading") : t("common.enterUrl")}
              form={urlFormId}
              type="submit"
            >
              {loader}
              {t("knowledge.mcp.addAndConnect")}
            </Button>
          ) : null) ??
          (step === "confirmation" ? (
            <Button
              key="confirmation"
              disabled={busy}
              disabledReason={t("common.loading")}
              onClick={confirmAuthorization}
              type="button"
            >
              {loader}
              {t("common.approve")}
            </Button>
          ) : null) ??
          (step === "token" ? (
            <Button
              key="token"
              disabled={busy || !hasInput}
              disabledReason={
                busy ? t("common.loading") : t("knowledge.mcp.enterToken")
              }
              form={tokenFormId}
              type="submit"
            >
              {loader ?? <KeyRoundIcon className="size-4" />}
              {t("knowledge.mcp.saveToken")}
            </Button>
          ) : null)
        }
      />
    </SheetFooter>
  );
};
