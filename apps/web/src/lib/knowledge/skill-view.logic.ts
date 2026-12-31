import * as v from "valibot";

export const skillViewSchema = v.picklist([
  "overview",
  "text",
  "tests",
  "monitor",
  "settings",
]);
export type SkillEditorTab = v.InferOutput<typeof skillViewSchema>;
