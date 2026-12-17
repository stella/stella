import type { DateFormatStyle } from "@stll/template-conditions";

import type { BusinessRegistrySlug } from "./business-registries";

export const TEMPLATE_INPUT_TYPES = [
  "text",
  "number",
  "boolean",
  "date",
  "select",
] as const;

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
