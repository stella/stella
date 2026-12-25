import { useAIKeyGate } from "@/components/require-ai-key";
import { api } from "@/lib/api";

// Selection and bilingual mirroring are optional enhancements to manual edits.
// Neither should prompt for credentials or send text before AI is available.
export const useTemplateFieldSuggestions = () => {
  const { availability } = useAIKeyGate("templates.suggest-fields");
  return availability === "available"
    ? api.templates["suggest-fields"].post
    : null;
};
