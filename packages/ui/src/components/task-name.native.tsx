import type { ComponentProps } from "react";

import { cn } from "../lib/utils";
import {
  TASK_NAME_PLACEHOLDER_CLASS_NAME,
  type TaskNameValue,
  useTaskDisplayName,
} from "./task-name.shared";
import { Text } from "./text.native";

export const TaskName = ({
  name,
  className,
  ...props
}: Omit<ComponentProps<typeof Text>, "children"> & { name: TaskNameValue }) => {
  const { label, isPlaceholder } = useTaskDisplayName(name);
  return (
    <Text
      className={cn(
        className,
        isPlaceholder && TASK_NAME_PLACEHOLDER_CLASS_NAME,
      )}
      {...props}
    >
      {label}
    </Text>
  );
};

export { useTaskDisplayName } from "./task-name.shared";
