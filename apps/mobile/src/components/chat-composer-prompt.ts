// On iOS, RCTUITextView adds the placeholder to the accessible name while empty.
export const chatComposerPrompt = (
  platform: string,
  value: string,
  prompt: string,
) =>
  platform === "ios" && value.length === 0
    ? { placeholder: prompt }
    : { placeholder: prompt, accessibilityLabel: prompt };
