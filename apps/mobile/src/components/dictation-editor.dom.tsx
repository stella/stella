"use dom";

import dmSansRegular from "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf";
import dmSansMedium from "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf";
import dmSansSemiBold from "@expo-google-fonts/dm-sans/600SemiBold/DMSans_600SemiBold.ttf";
import type { DOMProps } from "expo/dom";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { interfaceFontFaces, useDomAppearance } from "@/components/dom-theme";
import type { DomAppearance } from "@/components/dom-theme";

type DictationEditorProps = {
  /** The app's appearance, which sets the web view's `dark` class. */
  appearance: DomAppearance;
  label: string;
  /** The text the editor opens with; it owns the text from then on. */
  markdown: string;
  onChange: (markdown: string) => Promise<void>;
  /** The person's text size, as the platform scales the app's own text. */
  textScale: number;
  dom?: DOMProps;
};

const NO_IMAGES = () => false;
/** A dictated link is text to correct, not a place to go. */
const LINKS_STAY_TEXT = () => undefined;

/** The app's face and a phone's text size; the editor reads both by name. */
const STYLES = `${interfaceFontFaces([
  [dmSansRegular, 400],
  [dmSansMedium, 500],
  [dmSansSemiBold, 600],
])}
:root{--font-sans:"DM Sans",system-ui,sans-serif;--text-sm:1rem;}
html,body{height:100%;margin:0;background:var(--background);color:var(--foreground);-webkit-text-size-adjust:100%;-webkit-tap-highlight-color:transparent;}
.dictation{box-sizing:border-box;display:flex;flex-direction:column;height:100dvh;}
/* A heading stays a step above the text, not a multiple of large text. */
.dictation h1{font-size:calc(1rem + 8px)!important;}
.dictation h2{font-size:calc(1rem + 4px)!important;}
.dictation h3{font-size:calc(1rem + 2px)!important;}`;

/**
 * The editor the desktop opens a cleaned-up dictation in, on the phone:
 * headings, lists and bold as they will look, edited in place.
 */
const DictationEditor = ({
  appearance,
  label,
  markdown,
  onChange,
  textScale,
}: DictationEditorProps) => {
  useDomAppearance(appearance);
  useExternalSyncEffect(() => {
    document.documentElement.style.fontSize = `${String(16 * textScale)}px`;
  }, [textScale]);

  return (
    <>
      <style>{STYLES}</style>
      <div className="dictation">
        <MarkdownHybridEditor
          allowsImageSource={NO_IMAGES}
          // Copy and Save read the text the moment they are pressed.
          changeEmission="immediate"
          label={label}
          markdown={markdown}
          onMarkdownChange={(next) => {
            void onChange(next);
          }}
          onOpenLink={LINKS_STAY_TEXT}
        />
      </div>
    </>
  );
};

export default DictationEditor;
