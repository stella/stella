import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { TextSeparator } from "@stll/ui/separator";

import type { AskedVersion } from "@/components/chat/version-change.logic";
import {
  useIsVersionFileInSight,
  useShowVersionFile,
} from "@/components/inspector/use-show-version-file";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { fieldFileOptions } from "@/lib/workspaces/queries/entity-versions";

type VersionStartLineProps = {
  /** The version the chat goes by from here; `undefined` draws nothing. */
  version: AskedVersion | undefined;
  /** The file the chat stands over. A chat elsewhere looks for the document
   * beside it. */
  openFileFieldId: string | undefined;
  workspaceId: string | undefined;
};

/** The line across a chat where it begins to go by another version of the
 * document. Its words open that version beside the chat. */
export const VersionStartLine = ({
  version,
  openFileFieldId,
  workspaceId,
}: VersionStartLineProps) => {
  if (version === undefined) {
    return null;
  }
  return (
    // As tall as the button, so nothing moves once the words become one.
    <TextSeparator className="min-h-7 sm:min-h-6 pointer-coarse:min-h-11">
      {workspaceId === undefined ? (
        <VersionName version={version} />
      ) : (
        <VersionLink
          openFileFieldId={openFileFieldId}
          version={version}
          workspaceId={workspaceId}
        />
      )}
    </TextSeparator>
  );
};

const VersionName = ({ version }: { version: AskedVersion }) => {
  const t = useTranslations();
  return t("chat.versionFromHere", { version: String(version.versionNumber) });
};

type VersionLinkProps = VersionStartLineProps & {
  version: AskedVersion;
  workspaceId: string;
};

const VersionLink = ({
  version,
  openFileFieldId,
  workspaceId,
}: VersionLinkProps) => {
  const t = useTranslations();
  const { entityId, fieldId, versionNumber } = version;
  const isInSight = useIsVersionFileInSight({ workspaceId, entityId, fieldId });
  const isOpen = openFileFieldId === fieldId || isInSight;
  // A version that was deleted, or that this person may not open, has no file.
  const stored = queryView(
    useQuery(
      fieldFileOptions({ workspaceId, entityId, fieldId, enabled: !isOpen }),
    ),
  );
  const file = stored.type === "items" ? stored.items.file : null;
  const showVersionFile = useShowVersionFile({ workspaceId, entityId });
  if (isOpen || file === null) {
    return (
      <span aria-current={isOpen ? "true" : undefined}>
        <VersionName version={version} />
      </span>
    );
  }
  return (
    <Button
      aria-label={t("chat.versionOpen", { version: String(versionNumber) })}
      className="pointer-coarse:min-h-11"
      onClick={() =>
        detached(
          showVersionFile(file, { sidePanel: "front" }),
          "version-start-line.open",
        )
      }
      size="inline"
      variant="link"
    >
      <VersionName version={version} />
    </Button>
  );
};
