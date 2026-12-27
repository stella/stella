import { Stack } from "expo-router";

import { BAR_DRAWABLES } from "@/bar-drawables.gen";

/** `bar-glyph.tsx` for Android's bar, which draws and tints a drawable. */
export const barGlyph = (glyph: keyof typeof BAR_DRAWABLES) => (
  <Stack.Toolbar.Icon renderingMode="template" src={BAR_DRAWABLES[glyph]} />
);
