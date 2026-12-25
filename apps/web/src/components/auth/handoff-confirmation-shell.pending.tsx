import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";

export const HandoffShell = ({
  title,
  account,
  confirm,
  cancel,
}: {
  title: ReactNode;
  account: ReactNode;
  confirm: ReactNode;
  cancel: ReactNode;
}) => (
  <div className="flex w-full max-w-md flex-col gap-4">
    <Heading level={1} variant="title">
      {title}
    </Heading>
    <p>{account}</p>
    <div className="flex flex-wrap gap-2">
      {confirm}
      {cancel}
    </div>
  </div>
);
