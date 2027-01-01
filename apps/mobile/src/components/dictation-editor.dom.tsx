"use dom";

import { Suspense, use, useState } from "react";

import dmSansRegular from "@expo-google-fonts/dm-sans/400Regular/DMSans_400Regular.ttf";
import dmSansMedium from "@expo-google-fonts/dm-sans/500Medium/DMSans_500Medium.ttf";
import dmSansSemiBold from "@expo-google-fonts/dm-sans/600SemiBold/DMSans_600SemiBold.ttf";
import type { DOMProps } from "expo/dom";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { useExternalSyncEffect } from "@stll/ui/effects";

import { interfaceFontFaces, useDomAppearance } from "@/components/dom-theme";
import type { DomAppearance } from "@/components/dom-theme";

export type DictationEditorProps = {
  /** The app's appearance, which sets the web view's `dark` class. */
  appearance: DomAppearance;
  label: string;
  onChange: (markdown: string) => Promise<void>;
  /**
   * The text as it stands, asked each time the editor opens; it owns the
   * text from then on. Not a prop: the system restarts a web view under
   * memory pressure, and it then starts from the first props it was given.
   */
  readMarkdown: () => Promise<string>;
  /** Which writing of the text it is: another one is read and opened anew. */
  revision: number;
  /** While the text is being written anew, which would replace what is typed. */
  readOnly: boolean;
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
  onChange,
  readMarkdown,
  readOnly,
  revision,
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
        <Writing
          key={revision}
          label={label}
          onChange={onChange}
          readMarkdown={readMarkdown}
          readOnly={readOnly}
        />
      </div>
    </>
  );
};

/** One writing of the text, from the moment it is asked for. */
const Writing = ({
  readMarkdown,
  ...editor
}: Pick<
  DictationEditorProps,
  "label" | "onChange" | "readMarkdown" | "readOnly"
>) => {
  const [opened] = useState(readMarkdown);
  return (
    <Suspense>
      <OpenedEditor {...editor} opened={opened} />
    </Suspense>
  );
};

const OpenedEditor = ({
  label,
  onChange,
  opened,
  readOnly,
}: Pick<DictationEditorProps, "label" | "onChange" | "readOnly"> & {
  opened: Promise<string>;
}) => (
  <MarkdownHybridEditor
    allowsImageSource={NO_IMAGES}
    // Copy and Save read the text the moment they are pressed.
    changeEmission="immediate"
    label={label}
    markdown={use(opened)}
    onMarkdownChange={(next) => {
      void onChange(next);
    }}
    onOpenLink={LINKS_STAY_TEXT}
    readOnly={readOnly}
  />
);

export default DictationEditor;
