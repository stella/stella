import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { stellaToast } from "@stll/ui/toast";

import { memberKnowledgeActions } from "@/features/knowledge/member/member-knowledge";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import {
  TEMPLATE_INTENT_TITLE_KEYS,
  type TemplateIntent,
} from "@/lib/knowledge/catalogue-intent";
import { organizationListOptions } from "@/lib/organization/list-options";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { UseTemplateDialog } from "@/routes/knowledge/-components/use-template-dialog";

type MemberCatalogueTemplateActionsProps = {
  /** The organization the page's gate selected; the install lands there. */
  organizationId: string;
  packId: string;
  templateSlug: string;
  templateName: string;
  /** The act named in the page's query on return from sign-in, if any. */
  intent: TemplateIntent | undefined;
  /** Drops the act from the page's query once it is confirmed or cancelled. */
  onIntentSettled: () => void;
};

/**
 * A member's actions on a catalogue template. Each one is confirmed first,
 * naming the template and the organization it will land in, then copies the
 * template into that library through the existing install endpoint and
 * carries on: the fill dialog, a note that it was added, or the download.
 * An act named in the page's query opens the same confirmation.
 */
export const MemberCatalogueTemplateActions = ({
  organizationId: activeOrganizationId,
  packId,
  templateSlug,
  templateName,
  intent,
  onIntentSettled,
}: MemberCatalogueTemplateActionsProps) => {
  const t = useTranslations();
  const { id: userId } = useAuthenticatedUser();
  const organizationsQuery = useQuery(organizationListOptions(userId));
  const organizationsView = queryView(organizationsQuery);
  useQueryViewError(organizationsView, "MemberCatalogueTemplateActions:query");
  const organizations =
    organizationsView.type === "items" ? organizationsView.items : undefined;
  const organizationName =
    organizations?.find(({ id }) => id === activeOrganizationId)?.name ?? "";
  const templateActions = memberKnowledgeActions.useTemplateActions();
  const [confirming, setConfirming] = useState<TemplateIntent | null>(
    intent ?? null,
  );
  const [running, setRunning] = useState(false);
  const [fillTemplateId, setFillTemplateId] = useState<string | null>(null);

  const settle = () => {
    setConfirming(null);
    if (intent !== undefined) {
      onIntentSettled();
    }
  };

  const install = async (): Promise<string | null> => {
    const answer = await Result.tryPromise(
      async () =>
        await templateActions.installFromCatalogue({ packId, templateSlug }),
    );
    if (answer.isErr()) {
      notifyUserError(
        answer.error.cause,
        t("knowledge.catalogue.installFailed"),
        {
          description: userErrorFromThrown(
            answer.error,
            t("common.unexpectedError"),
          ),
        },
      );
      return null;
    }
    // A deployment without bundled packs answers its gate's marker instead.
    const installed =
      "items" in answer.value
        ? answer.value.items.find(({ slug }) => slug === templateSlug)
        : undefined;
    if (installed === undefined) {
      notifyUserProblem(
        "template-install",
        t("knowledge.catalogue.installFailed"),
      );
      return null;
    }
    return installed.templateId;
  };

  const run = async (act: TemplateIntent) => {
    setRunning(true);
    const templateId = await install().finally(() => {
      setRunning(false);
    });
    if (templateId === null) {
      return;
    }
    switch (act) {
      case "use":
        setFillTemplateId(templateId);
        return;
      case "add":
        stellaToast.add({
          type: "success",
          title: t("knowledge.catalogue.added", { name: templateName }),
        });
        return;
      case "download": {
        await memberKnowledgeActions.downloadTemplateSource({
          templateId,
          fallback: t("common.unexpectedError"),
        });
        return;
      }
      default: {
        act satisfies never;
        panic(`Unhandled template act: ${String(act)}`);
      }
    }
  };

  return (
    <>
      <Button
        disabled={running}
        disabledReason={t("common.installing")}
        onClick={() => setConfirming("use")}
        size="sm"
      >
        {t("templates.useTemplate")}
      </Button>
      <Button
        disabled={running}
        disabledReason={t("common.installing")}
        onClick={() => setConfirming("add")}
        size="sm"
        variant="outline"
      >
        {t("knowledge.catalogue.addToLibrary")}
      </Button>
      <Button
        disabled={running}
        disabledReason={t("common.installing")}
        onClick={() => setConfirming("download")}
        size="sm"
        variant="outline"
      >
        {t("common.download")}
      </Button>

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            settle();
          }
        }}
        open={confirming !== null}
      >
        <DialogPopup className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {confirming === null
                ? ""
                : t(TEMPLATE_INTENT_TITLE_KEYS[confirming], {
                    name: templateName,
                    organization: organizationName,
                  })}
            </DialogTitle>
            <DialogDescription>
              {t("knowledge.catalogue.confirmDescription", {
                organization: organizationName,
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
              }
              main={
                <Button
                  disabled={confirming === null}
                  disabledReason={t("common.chooseAction")}
                  onClick={() => {
                    const act = confirming;
                    settle();
                    if (act !== null) {
                      detached(run(act), "knowledge-catalogue.run");
                    }
                  }}
                >
                  {t("common.confirm")}
                </Button>
              }
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      {fillTemplateId !== null && (
        <UseTemplateDialog
          onOpenChange={(open) => {
            if (!open) {
              setFillTemplateId(null);
            }
          }}
          open
          templateId={fillTemplateId}
          templateName={templateName}
        />
      )}
    </>
  );
};
