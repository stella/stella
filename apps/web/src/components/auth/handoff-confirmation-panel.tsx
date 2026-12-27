import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { HandoffShell } from "./handoff-confirmation-shell.pending";

type HandoffConfirmationPanelProps = {
  email: string;
  organizationName: string;
  submissionStatus: "ready" | "submitting";
  onConfirm: () => void;
  onCancel: () => void;
};

export const useHandoffConfirmationContent = ({
  email,
  organizationName,
  submissionStatus,
  onConfirm,
  onCancel,
}: HandoffConfirmationPanelProps) => {
  const t = useTranslations();
  return {
    title: t("auth.handoffTitle"),
    account: t.rich("auth.handoffAccount", {
      email,
      organizationName,
      account: (chunks) => <bdi>{chunks}</bdi>,
      organization: (chunks) => <bdi>{chunks}</bdi>,
    }),
    confirm: (
      <Button
        className="w-full"
        onClick={onConfirm}
        disabled={submissionStatus === "submitting"}
        disabledReason={t("auth.confirmingHandoff")}
        size="lg"
      >
        {t("common.confirm")}
      </Button>
    ),
    cancel: (
      <Button
        variant="ghost"
        onClick={onCancel}
        disabled={submissionStatus === "submitting"}
        disabledReason={t("auth.confirmingHandoff")}
      >
        {t("common.cancel")}
      </Button>
    ),
  };
};

export const HandoffConfirmationPanel = (
  props: HandoffConfirmationPanelProps,
) => {
  const content = useHandoffConfirmationContent(props);
  return <HandoffShell {...content} />;
};
