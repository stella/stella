// Passive regression fixture for
// `mobile-file-name-owner/mobile-file-name-owner`: a file name breaks where FileName
// allows it.

import type { ReactNode } from "react";

type Part = (props: {
  children?: ReactNode;
  name?: string;
  selectable?: boolean;
}) => ReactNode;

export const Names = ({
  FileName,
  Text,
  file,
}: {
  FileName: Part;
  Text: Part;
  file: { fileName: string };
}) => [
  <Text key="bare">
    {/* oxlint-disable-next-line mobile-file-name-owner/mobile-file-name-owner -- bare name */}
    {file.fileName}
  </Text>,
  // expect-clean: mobile-file-name-owner/mobile-file-name-owner
  <FileName key="owned" name={file.fileName} />,
  <Text key="selectable" selectable>
    {file.fileName}
  </Text>,
];
