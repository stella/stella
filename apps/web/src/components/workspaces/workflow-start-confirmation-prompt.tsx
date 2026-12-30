import { createContext, use, useCallback, useRef, useState } from "react";
import type { PropsWithChildren } from "react";

import { useTranslations } from "use-intl";

import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import { useMountEffect } from "@stll/ui/effects";

type WorkflowStartConfirmationInput = {
  entityCount: number;
};

type WorkflowStartConfirmationPrompt = (
  input: WorkflowStartConfirmationInput,
) => Promise<boolean>;

type PendingPrompt = WorkflowStartConfirmationInput & {
  resolve: (confirmed: boolean) => void;
};

const defaultPrompt: WorkflowStartConfirmationPrompt = async () =>
  await Promise.resolve(false);

const WorkflowStartConfirmationPromptContext =
  createContext<WorkflowStartConfirmationPrompt>(defaultPrompt);

export const WorkflowStartConfirmationPromptProvider = ({
  children,
}: PropsWithChildren) => {
  const t = useTranslations();
  const pendingPromptRef = useRef<PendingPrompt | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<PendingPrompt | null>(
    null,
  );
  const lastEntityCountRef = useRef(0);

  const settlePrompt = useCallback((confirmed: boolean) => {
    const prompt = pendingPromptRef.current;
    pendingPromptRef.current = null;
    setPendingPrompt(null);
    prompt?.resolve(confirmed);
  }, []);

  const confirmLargeRun = useCallback<WorkflowStartConfirmationPrompt>(
    async (input) => {
      pendingPromptRef.current?.resolve(false);

      return await new Promise((resolve) => {
        const nextPrompt = { ...input, resolve };
        pendingPromptRef.current = nextPrompt;
        lastEntityCountRef.current = input.entityCount;
        setPendingPrompt(nextPrompt);
      });
    },
    [],
  );

  useMountEffect(() => () => {
    const prompt = pendingPromptRef.current;
    pendingPromptRef.current = null;
    prompt?.resolve(false);
  });

  return (
    <WorkflowStartConfirmationPromptContext.Provider value={confirmLargeRun}>
      {children}
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            settlePrompt(false);
          }
        }}
        open={pendingPrompt !== null}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("workspaces.workflow.largeRunPrompt.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("workspaces.workflow.largeRunPrompt.description", {
                // oxlint-disable-next-line react/refs -- latest-value mirror written alongside pendingPrompt in confirmLargeRun; read during render only while the dialog is shown, bridging its exit animation when pendingPrompt clears
                count: lastEntityCountRef.current,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <Button onClick={() => settlePrompt(false)} variant="outline">
                  {t("common.cancel")}
                </Button>
              }
              main={
                <Button onClick={() => settlePrompt(true)}>
                  {t("workspaces.workflow.largeRunPrompt.start")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </WorkflowStartConfirmationPromptContext.Provider>
  );
};

export const useWorkflowStartConfirmationPrompt = () =>
  use(WorkflowStartConfirmationPromptContext);
