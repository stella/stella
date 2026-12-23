import { DocumentMark } from "@stll/ui/document-mark";
import { FileCodeIcon, FileIcon, FileTextIcon } from "@stll/ui/icons";

import { isMarkdownFile } from "@/lib/consts";

const CODE_EXTENSIONS = {
  json: true,
  yml: true,
  yaml: true,
  toml: true,
  ts: true,
  tsx: true,
  js: true,
  jsx: true,
  py: true,
  rb: true,
  sh: true,
} as const;
const TEXT_EXTENSIONS = { mdx: true, txt: true, csv: true, tsv: true } as const;

/** The mark of a skill's file, by its kind. */
export const SkillFileIcon = ({ fileName }: { fileName: string }) => {
  // Recognise markdown via the shared MIME/extension helper so the file view,
  // the inspector rail, and the panel all agree on what counts as markdown.
  if (isMarkdownFile({ fileName })) {
    return <DocumentMark className="size-4 shrink-0" kind="markdown" />;
  }
  const dotIndex = fileName.lastIndexOf(".");
  const ext = dotIndex === -1 ? "" : fileName.slice(dotIndex + 1).toLowerCase();
  if (Object.hasOwn(TEXT_EXTENSIONS, ext)) {
    return <FileTextIcon className="size-4 shrink-0" />;
  }
  if (Object.hasOwn(CODE_EXTENSIONS, ext)) {
    return <FileCodeIcon className="size-4 shrink-0" />;
  }
  return <FileIcon className="size-4 shrink-0" />;
};
