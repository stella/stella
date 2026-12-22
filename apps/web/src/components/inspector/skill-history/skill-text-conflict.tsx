import { useState } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";

import { CopyControl } from "@/components/copy-control";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";

import { lastColleague, type SkillEditors } from "./skill-text-conflict.logic";
import { useReadSkillAgain } from "./use-read-skill-again";
import type { SkillText } from "./use-skill-text";

type TextConflictNoticeProps = {
  changedBy: string | undefined;
  /** What the text belongs to: a file's name or a field's label. */
  name: string;
  /** Brings the stored text in; false when it could not be read. */
  onLoad: () => Promise<boolean>;
  /** The text that is not saved. */
  typed: string;
};

/**
 * Somebody else changed what is being typed into. Both ways on are here: take
 * the own text along, or take the stored one, which drops the own.
 */
export const TextConflictNotice = ({
  changedBy,
  name,
  onLoad,
  typed,
}: TextConflictNoticeProps) => {
  const t = useTranslations();
  const [step, setStep] = useState<"closed" | "asking" | "loading">("closed");
  const bdi = (chunks: ReactNode) => <BidiText>{chunks}</BidiText>;
  const load = async () => {
    setStep("loading");
    if (!(await onLoad())) {
      notifyUserProblem("expected", t("common.somethingWentWrong"));
    }
    setStep("closed");
  };
  return (
    <div className="mx-auto w-full max-w-5xl px-4 pt-2" role="alert">
      <ReviewOutOfDateNotice
        actionLabel={t("knowledge.agentSkills.textConflict.loadLatest")}
        actionPending={step === "loading"}
        className="mb-0"
        onAction={() => setStep("asking")}
        reasons={[
          {
            id: "not-saved",
            label: t.rich("knowledge.agentSkills.textConflict.notSaved", {
              bdi,
              name,
            }),
          },
          ...(changedBy === undefined
            ? []
            : [
                {
                  id: "changed-by",
                  label: t.rich(
                    "knowledge.agentSkills.textConflict.changedBy",
                    {
                      bdi,
                      name: changedBy,
                    },
                  ),
                },
              ]),
        ]}
        secondaryAction={
          <CopyControl
            label={t("knowledge.agentSkills.textConflict.copyText")}
            size="xs"
            text={typed}
            variant="outline"
          />
        }
      />
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            setStep("closed");
          }
        }}
        open={step === "asking"}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t.rich("knowledge.agentSkills.textConflict.loadLatestConfirm", {
                bdi,
                name,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="ghost" />}>
              {t("common.goBackToEditing")}
            </AlertDialogClose>
            <Button
              onClick={() => detached(load(), "skill-text.load-latest")}
              variant="destructive"
            >
              {t("knowledge.agentSkills.textConflict.loadLatest")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
};

type SkillTextConflictProps = {
  /** The file on screen, whose conflict comes first. */
  path: string;
  /** The skill as last read, which tells who changed it. */
  skill: SkillEditors | undefined;
  skillId: string;
  text: SkillText;
};

/** Says which file somebody else changed under text typed here, if any. */
export const SkillTextConflict = ({
  path,
  skill,
  skillId,
  text: { owner, unsaved },
}: SkillTextConflictProps) => {
  const { id: userId } = useAuthenticatedUser();
  const readAgain = useReadSkillAgain(skillId);
  const conflicts = [...unsaved].filter(
    ([, { failure }]) => failure === "conflict",
  );
  const conflict = conflicts.find(([at]) => at === path) ?? conflicts.at(0);
  if (conflict === undefined) {
    return null;
  }
  const [at, text] = conflict;
  return (
    <TextConflictNotice
      changedBy={skill && lastColleague(skill, { path: at, userId })?.name}
      key={at}
      name={at.split("/").at(-1) ?? at}
      onLoad={async () => {
        // The own text goes only once the stored one is here.
        if ((await readAgain()) === null) {
          return false;
        }
        owner.discardOnly(new Map([[at, text]]));
        return true;
      }}
      typed={
        // The frontmatter is not part of what the editor shows.
        at === SKILL_FILE_NAME ? toEditorMarkdown(text.content) : text.content
      }
    />
  );
};
