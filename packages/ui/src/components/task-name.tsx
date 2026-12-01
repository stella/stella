import type { ReactNode } from "react";

import { BidiText } from "./bidi-text";
import {
  TASK_NAME_PLACEHOLDER_CLASS_NAME,
  type TaskNameValue,
  useTaskDisplayName,
} from "./task-name.shared";

export const TaskName = ({
  name,
  renderName,
}: {
  name: TaskNameValue;
  renderName?: (name: string) => ReactNode;
}) => {
  const { label, isPlaceholder } = useTaskDisplayName(name);
  return (
    <BidiText
      className={isPlaceholder ? TASK_NAME_PLACEHOLDER_CLASS_NAME : undefined}
    >
      {isPlaceholder || renderName === undefined ? label : renderName(label)}
    </BidiText>
  );
};

export { useTaskDisplayName } from "./task-name.shared";
