import { parseIntegerToken } from "@stll/agent-input/numeric-token";

/** Existing restores share the free-text label column with user annotations.
 * Only the complete generated form can identify a previous version. */
export const versionDisplayLabel = (
  version: { label: string | null; versionNumber: number },
  t: (
    key: "fileDetail.restoredFromVersion",
    values: { version: string },
  ) => string,
) => {
  if (version.label === null) {
    return null;
  }
  const source = /^Restored from v([1-9][0-9]*)$/u.exec(version.label)?.at(1);
  return source !== undefined &&
    parseIntegerToken(source, {
      sign: "unsigned",
      max: version.versionNumber - 1,
    }).isOk()
    ? t("fileDetail.restoredFromVersion", { version: source })
    : version.label;
};
