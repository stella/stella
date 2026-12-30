import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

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
import { RotateCcwIcon } from "@stll/ui/icons";
import {
  Sheet,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Skeleton, SKELETON_ROW_KEYS } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { PlaybookVersionItem } from "@/lib/knowledge/playbook-types";
import {
  knowledgeKeys,
  playbookVersionsOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";

type PlaybookVersionHistorySheetProps = {
  onOpenChange: (open: boolean) => void;
  // Called once a restore has succeeded and the detail/versions/list queries
  // have been invalidated, so the editor can pick up the restored draft.
  onRestored: () => void;
  open: boolean;
  organizationId: string;
  playbookId: string;
};

export const PlaybookVersionHistorySheet = (
  props: PlaybookVersionHistorySheetProps,
) => (
  <Sheet onOpenChange={props.onOpenChange} open={props.open}>
    {props.open ? <PlaybookVersionHistorySheetBody {...props} /> : null}
  </Sheet>
);

const HISTORY_ROW_KEYS = SKELETON_ROW_KEYS.slice(0, 3);

const PlaybookVersionHistorySheetBody = ({
  onOpenChange,
  onRestored,
  organizationId,
  playbookId,
}: PlaybookVersionHistorySheetProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();

  const dataQuery = useQuery(
    playbookVersionsOptions(organizationId, playbookId),
  );
  const { isLoading } = dataQuery;
  const dataView = queryView(dataQuery, {
    isEmpty: (data) => data.items.length === 0,
  });
  const data = dataView.type === "items" ? dataView.items : undefined;
  const versions = data ? data.items : [];

  const restore = useMutation({
    mutationFn: async (version: number) => {
      const response = await api
        .playbooks({ playbookId: toSafeId<"playbookDefinition">(playbookId) })
        .versions({ version })
        .restore.post();
      unwrapApiResponse(response);
    },
    onSuccess: async () => {
      // The definition (detail), its version list, and the playbook list
      // badge all share the `playbooks.all` prefix, so one invalidation
      // covers all three.
      await queryClient.invalidateQueries({
        queryKey: knowledgeKeys.playbooks.all(organizationId),
      });
      stellaToast.add({
        title: t("knowledge.playbooks.versions.restoredToast"),
        type: "success",
      });
      onRestored();
      onOpenChange(false);
    },
    onError: (error) => {
      notifyUserError(error, t("knowledge.playbooks.versions.restoreFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  return (
    <SheetPopup side="inline-end" closeLabel={t("common.close")}>
      <SheetHeader>
        <SheetTitle>
          {t("knowledge.playbooks.versions.versionHistory")}
        </SheetTitle>
      </SheetHeader>
      <SheetPanel>
        {dataView.type !== "pending" && <QueryViewFeedback view={dataView} />}
        <div className="flex flex-col gap-2">
          {isLoading &&
            HISTORY_ROW_KEYS.map((key) => (
              <Skeleton className="h-14 w-full rounded-lg" key={key} />
            ))}

          {!isLoading && dataView.type !== "error" && versions.length === 0 && (
            <p className="text-muted-foreground py-4 text-center text-sm">
              {t("common.noVersions")}
            </p>
          )}

          {!isLoading &&
            versions.map((version) => (
              <VersionRow
                key={version.version}
                onRestore={() => restore.mutate(version.version)}
                restoring={
                  restore.isPending && restore.variables === version.version
                }
                version={version}
              />
            ))}
        </div>
      </SheetPanel>
    </SheetPopup>
  );
};

const VersionRow = ({
  version,
  onRestore,
  restoring,
}: {
  version: PlaybookVersionItem;
  onRestore: () => void;
  restoring: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const canRestore = usePermissions({ playbook: ["update"] });
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <div className="border-border flex items-center justify-between gap-3 rounded-lg border p-3">
      <div className="min-w-0 flex-1">
        <TruncatedText
          className="text-sm font-medium"
          dir="auto"
          render={<p />}
        >
          {t("common.versionLabel", { version: String(version.version) })}
          {" · "}
          {version.name}
        </TruncatedText>
        <p className="text-muted-foreground text-xs">
          {format.dateTime(
            new Date(version.createdAt),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          )}
        </p>
      </div>
      {canRestore && (
        <AlertDialog onOpenChange={setConfirmOpen} open={confirmOpen}>
          <Button
            aria-label={t("common.restore")}
            onClick={() => setConfirmOpen(true)}
            size="sm"
            variant="outline"
          >
            <RotateCcwIcon />
            {t("common.restore")}
          </Button>
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("common.restore")}</AlertDialogTitle>
              <AlertDialogDescription>
                {t("knowledge.playbooks.versions.confirmRestore")}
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
                    disabled={restoring}
                    disabledReason={t("common.restoring")}
                    loading={restoring}
                    onClick={() => {
                      setConfirmOpen(false);
                      onRestore();
                    }}
                    variant="destructive"
                  >
                    {t("common.restore")}
                  </Button>
                }
              />
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </div>
  );
};
