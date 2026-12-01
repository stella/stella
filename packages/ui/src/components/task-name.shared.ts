import { useTranslations } from "use-intl";

export type TaskNameValue = string | null | undefined;

export const TASK_NAME_PLACEHOLDER_CLASS_NAME = "text-muted-foreground";

/** Resolve a display label without replacing any user-authored name. */
export const taskDisplayName = (name: TaskNameValue, untitled: () => string) =>
  typeof name !== "string" || name.trim() === ""
    ? { label: untitled(), isPlaceholder: true }
    : { label: name, isPlaceholder: false };

export const useTaskDisplayName = (name: TaskNameValue) => {
  const t = useTranslations();
  return taskDisplayName(name, () => t("tasks.untitled"));
};
