import { expect, test } from "bun:test";

import { chatComposerPrompt } from "./chat-composer-prompt";

test("VoiceOver names the multiline composer once before typing, while editing and after clearing", () => {
  for (const prompt of ["Ask stella", "Ask about this file"]) {
    for (const value of ["", " ", "A question", ""]) {
      const field = chatComposerPrompt("ios", value, prompt);
      // RCTUITextView.accessibilityLabel appends the visible placeholder.
      const name = [
        field.accessibilityLabel,
        value === "" ? field.placeholder : undefined,
      ]
        .filter((part) => part !== undefined)
        .join(" ");
      expect(name).toBe(prompt);
      expect(field.placeholder).toBe(prompt);
    }
  }
});

test("Android keeps the explicit name with or without a draft", () => {
  for (const value of ["", "A question"]) {
    expect(
      chatComposerPrompt("android", value, "Ask stella").accessibilityLabel,
    ).toBe("Ask stella");
  }
});
