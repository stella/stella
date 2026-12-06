import createIconSet from "@expo/vector-icons/createIconSet";
import codepoints from "lucide-static/font/codepoints.json";
import lucideFont from "lucide-static/font/lucide.ttf";

/**
 * lucide, the web's icon set, as a font: the glyphs of `icons.gen.ts`, drawn
 * by name, as More's rows draw theirs. lucide-static is a native asset that
 * moves only with a store build, so its glyphs can trail the web's lucide
 * version between builds. The platform's own bars take asset catalog images
 * of the same outlines instead (`bar-glyphs.gen.ts`).
 */
export const LucideGlyphs = createIconSet(codepoints, "lucide", lucideFont);
