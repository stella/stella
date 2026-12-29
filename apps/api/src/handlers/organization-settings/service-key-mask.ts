export const SAVED_SERVICE_KEY_MASK = "****************";

// An open form can still hold the previous supplier prefix and DeepL tier.
export const isServiceKeyMask = (value: string) =>
  value.includes(SAVED_SERVICE_KEY_MASK);
