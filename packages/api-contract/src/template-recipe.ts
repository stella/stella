import type {
  ConditionNode,
  DateFormatStyle,
  MarkerFieldConfig,
} from "@stll/template-conditions";

import type { BusinessRegistrySlug } from "./business-registries";

export const TEMPLATE_INPUT_TYPES = [
  "text",
  "number",
  "boolean",
  "date",
  "select",
] as const;

type TemplateInputField = Pick<
  MarkerFieldConfig,
  "aiPrompt" | "condition" | "formula"
> & {
  conditionAst?: ConditionNode | undefined;
};

/** Callers may override an AI draft or decision, but never a calculation. */
export const isFillableTemplateInputField = (
  field: TemplateInputField,
): boolean =>
  field.formula === undefined &&
  field.condition === undefined &&
  field.conditionAst === undefined;

/** Drafts and decisions run at fill time. AI-assisted inputs still ask the person. */
export const isTemplateFormInput = (field: TemplateInputField): boolean =>
  isFillableTemplateInputField(field) && field.aiPrompt === undefined;

export type TemplateRecipeDefinition = {
  fields: {
    path: string;
    label?: string | undefined;
    inputType?: (typeof TEMPLATE_INPUT_TYPES)[number] | undefined;
    options?: string[] | undefined;
    required?: boolean | undefined;
    aiPrompt?: string | undefined;
    aiAdapt?: boolean | undefined;
    aiSeesDocument?: boolean | undefined;
    optionsFrom?: string | undefined;
    lookup?:
      | {
          registry: BusinessRegistrySlug;
          formats: { key: string; template: string }[];
        }
      | undefined;
    hint?: string | undefined;
    dateFormat?: { locale: string; style: DateFormatStyle } | undefined;
  }[];
  loop?: { path: string } | undefined;
};
