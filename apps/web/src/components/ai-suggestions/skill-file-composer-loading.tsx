import { useTranslations } from "use-intl";

import { ComposerFrame } from "@stll/ui/composer-frame";

import { ComposerSendFace } from "@/components/chat/composer-row.pending";
import {
  DockedComposer,
  PromptBarPlaceholderContent,
} from "@/components/chat/docked-composer";

import { useSkillFileInstruction } from "./skill-file-instruction";

// The room the bar takes under the text, from the bar's first frame on.
import "./file-viewer-with-ai.css";

/** The skill file composer while its code loads: the same bar, not yet live. */
export const SkillFileComposerLoading = ({ path }: { path: string }) => {
  const t = useTranslations();
  const label = useSkillFileInstruction(path);
  return (
    <>
      <span className="sr-only" role="status">
        {t("common.loading")}
      </span>
      <DockedComposer
        bar={
          <ComposerFrame
            aria-hidden
            empty
            placeholder={
              <PromptBarPlaceholderContent>{label}</PromptBarPlaceholderContent>
            }
            ring="none"
            stature="compact"
            surface="document"
            text={null}
            trailing={<ComposerSendFace />}
          />
        }
      />
    </>
  );
};
