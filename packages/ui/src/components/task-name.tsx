import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { BidiText } from "./bidi-text";
import {
  TASK_NAME_PLACEHOLDER_CLASS_NAME,
  type TaskNameValue,
  useTaskDisplayName,
} from "./task-name.shared";
import { Text, type TextVariant } from "./text";
import {
  TRUNCATED_TEXT_LINES_CLASS,
  type TruncatedTextLines,
} from "./truncated-text-face";

export const TaskName = ({
  className,
  name,
  numberOfLines,
  renderName,
  variant,
}: {
  className?: string;
  name: TaskNameValue;
  numberOfLines?: Exclude<TruncatedTextLines, "none">;
  renderName?: (name: string) => ReactNode;
  variant?: TextVariant;
}) => {
  const { label, isPlaceholder } = useTaskDisplayName(name);
  const classes = cn(
    numberOfLines !== undefined && TRUNCATED_TEXT_LINES_CLASS[numberOfLines],
    className,
    isPlaceholder && TASK_NAME_PLACEHOLDER_CLASS_NAME,
  );
  const content =
    isPlaceholder || renderName === undefined ? label : renderName(label);
  if (variant !== undefined) {
    return (
      <Text className={classes} variant={variant}>
        <BidiText>{content}</BidiText>
      </Text>
    );
  }
  return <BidiText className={classes || undefined}>{content}</BidiText>;
};
// Read by the box that cuts it (./truncated-value.ts). Defined rather than
// assigned: an assignment would join the component's published type.
Object.defineProperty(TaskName, "rendersLoneBdi", { value: true });

export { useTaskDisplayName } from "./task-name.shared";
