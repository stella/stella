import { documentPrompt, type DocumentPrompt } from "../../apps/api/src/lib/prompt-safety";

export const checked = (text: string) => ({
  system: "Describe the document.",
  // expect-clean: document-prompt-input/document-prompt-input
  prompt: documentPrompt`${text}` satisfies DocumentPrompt,
});

export const plain = (text: string) => ({
  system: "Describe the document.",
  // oxlint-disable-next-line document-prompt-input/document-prompt-input -- fixture: a plain string lacks the document input check
  prompt: text,
});

export const parts = (text: string) => ({
  system: "Describe the document.",
  // oxlint-disable-next-line document-prompt-input/document-prompt-input -- fixture: a message array needs the same check
  messages: [{ role: "user", content: text }],
});
