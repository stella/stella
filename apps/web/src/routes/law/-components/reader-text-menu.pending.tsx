import { ButtonFace } from "@stll/ui/control-face";

/** The two letters every reading app draws its text settings as. */
export const ReaderTextMenuGlyph = () => (
  <span aria-hidden="true" className="text-sm font-medium" translate="no">
    {/* oxlint-disable-next-line no-untranslated-jsx-literal/no-untranslated-jsx-literal -- a drawn sign for type size, the same in every language; the button's name is translated */}
    Aa
  </span>
);

/** `ReaderTextMenu` before its page mounts. */
export const ReaderTextMenuPending = () => (
  <ButtonFace size="icon-sm" variant="ghost">
    <ReaderTextMenuGlyph />
  </ButtonFace>
);
