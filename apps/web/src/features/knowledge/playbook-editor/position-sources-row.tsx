import { useRouter } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { UserText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { REVIEW_SECTION_LABEL_CLASS } from "@/components/ai-suggestions/review-passage-side";
import { openEntityInInspector } from "@/components/chat/entity-open";
import type { ResolvedPositionSource } from "@/features/knowledge/playbook-editor/playbook-editor.logic";
import { detached } from "@/lib/detached";
import { getCurrentWorkspaceDocument } from "@/lib/workspaces/use-workspace-view-params";

type PositionSourcesRowProps = {
  /** How many source documents the position lists, for every reader. */
  storedCount: number;
  /** The listed sources this reader can open. */
  sources: readonly ResolvedPositionSource[];
  onRemove: (source: ResolvedPositionSource) => void;
};

/**
 * The documents a position was taken from. Every reader sees how many the
 * position lists; a name and a matter appear only for a source the reader can
 * open, and only those can be removed. Document names are shown here and
 * never written into the position's text. Sources are added only by the
 * playbook builder.
 */
export const PositionSourcesRow = ({
  storedCount,
  sources,
  onRemove,
}: PositionSourcesRowProps) => {
  const t = useTranslations();
  const router = useRouter();
  if (storedCount === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className={REVIEW_SECTION_LABEL_CLASS}>
        {t("knowledge.playbooks.sourceDocumentCount", { count: storedCount })}
      </span>
      {sources.length > 0 && (
        <ul className="flex min-w-0 flex-wrap items-center gap-1">
          {sources.map((source) => (
            <li
              className="bg-muted-subtle flex max-w-full min-w-0 items-center rounded-md ps-2 text-xs"
              key={`${source.workspaceId}:${source.entityId}`}
            >
              <Button
                className="group/plain flex min-w-0 self-stretch"
                onClick={() =>
                  detached(
                    openEntityInInspector({
                      documentOnScreen: getCurrentWorkspaceDocument(
                        router.state.matches,
                      ),
                      entityId: source.entityId,
                      label: source.name,
                      workspaceId: source.workspaceId,
                    }),
                    "position-editor.open-source",
                  )
                }
                variant="plain"
              >
                <span className="group-hover/plain:text-foreground flex min-w-0 items-baseline gap-1.5 py-1">
                  <TruncatedText className="font-medium" render={<UserText />}>
                    {source.name}
                  </TruncatedText>
                  <TruncatedText
                    className="text-muted-foreground"
                    render={<UserText />}
                  >
                    {source.workspaceName}
                  </TruncatedText>
                </span>
              </Button>
              <Button
                aria-label={t("knowledge.playbooks.removeSource", {
                  documentName: source.name,
                })}
                className="shrink-0"
                onClick={() => onRemove(source)}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
