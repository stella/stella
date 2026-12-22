import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { TruncatedText } from "@stll/ui/truncated-text";

import { EntityKindIcon } from "@/components/workspaces/entity-kind-icon";
import { RowDeleteDialog } from "@/components/workspaces/row-delete-dialog";

import type { skillTreePaths } from "./skill-tree-paths.logic";

export type SkillTreeRequest = { type: "move" | "delete"; ids: string[] };

type Props = {
  request: SkillTreeRequest;
  paths: ReturnType<typeof skillTreePaths>;
  close: () => void;
  onDelete: (files: string[], folders: string[]) => void;
  onMove: (folder: string | null) => void;
};

export function SkillTreeDialog({
  request,
  paths,
  close,
  onDelete,
  onMove,
}: Props) {
  const t = useTranslations();
  const first = paths.roots.at(0);
  if (!first) {
    return null;
  }
  const onOpenChange = (open: boolean) => {
    if (!open) {
      close();
    }
  };
  if (request.type === "delete") {
    const count = paths.files.length + paths.folders.length;
    return (
      <RowDeleteDialog
        open
        name={first.path}
        isBulk={count > 1}
        selectedCount={count}
        onOpenChange={onOpenChange}
        onConfirm={() => {
          onDelete(paths.files, paths.folders);
          close();
        }}
      />
    );
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("common.moveTo")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {[null, ...paths.destinations].map((folder) => {
            const plan = paths.plan({ folder });
            const unchanged =
              plan.type === "ok" &&
              !plan.moves.length &&
              !plan.directories.length;
            return (
              <Button
                key={folder ?? ""}
                className="w-full justify-start"
                variant="ghost"
                disabled={unchanged || plan.type !== "ok"}
                disabledReason={
                  plan.type === "ok"
                    ? undefined
                    : t(`knowledge.agentSkills.${plan.type}`)
                }
                onClick={() => {
                  onMove(folder);
                  close();
                }}
              >
                <EntityKindIcon kind="folder" className="size-4" />
                <TruncatedText>
                  {folder ?? t("workspaces.copyToMatter.rootFolder")}
                </TruncatedText>
              </Button>
            );
          })}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" />}>
            {t("common.cancel")}
          </DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
