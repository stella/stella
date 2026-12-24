// A voice is drawn one way: the dots of `DotScope`.
//
// The dictation bubble, Transcribe and the microphone test all show that
// stella hears someone. Each drawn its own way (bars, a level meter, a wave)
// reads as three products, so `DotScope`
// (apps/desktop/src/dictation/DotScope.tsx) is the only drawing of a voice
// and `DictationBubble` the only frame of a running dictation.
//
// Flagged, in the desktop app outside DotScope:
//   import { WavesIcon } from "@stll/ui/icons";  // the glyph for a recording
//                                                // is FileAudioIcon
//   <span className="setup-wave" />
//   const Waveform = () => <div>...</div>;  // also Equalizer, SoundBars
//   <div role="meter"><div className="bg-primary" /></div>
//   <meter value={level} />
// Allowed:
//   <DotScope loudnessRef={loudnessRef} phase="listening" />
//   <div aria-valuenow={level} role="meter"><DotScope ... /></div>
//
// Syntax only: a name assembled at runtime, or bars that call themselves
// something else, are out of reach. A meter of something that is not a voice
// takes a reasoned suppression.

import type { Plugin } from "@oxlint/plugins";

import {
  classBaseName,
  classTokens,
  everyNode,
  getImportedName,
  isIdentifier,
  jsxName,
  staticStringValue,
} from "./utils.ts";

const WAVE_ICON =
  /^(?:Lucide)?(?:Waves|WavesLadder|AudioLines|AudioWaveform)(?:Icon)?$/u;
const DRAWN_VOICE_NAME =
  /(?:Wave|Waves|Waveform|Equali[sz]er|SoundBars|VoiceBars|LevelBars)$/u;
const WAVE_CLASS = /(?:^|-)(?:wave|waves|waveform|equali[sz]er)(?:-|$)/u;

/** The one drawing of a voice. */
const VOICE_DRAWING = "DotScope";

export default {
  meta: { name: "no-hand-drawn-voice" },
  rules: {
    "no-hand-drawn-voice": {
      meta: {
        type: "problem",
        messages: {
          drawnVoice:
            "A voice is drawn one way everywhere: `DotScope` from " +
            "apps/desktop/src/dictation/DotScope.tsx, inside `DictationBubble` " +
            "for a running dictation. Use it instead of a second wave, bars " +
            "or a level meter; extend it if it lacks something.",
          waveIcon:
            "A wave glyph is a second picture of a voice. Speaking is " +
            "`DictateIcon`, a recording is `FileAudioIcon` (as on the web and " +
            "the phone), and a live voice is `DotScope`.",
        },
      },
      createOnce(context) {
        const reportName = (name: unknown) => {
          if (
            isIdentifier(name) &&
            /^[A-Z]/u.test(name.name) &&
            DRAWN_VOICE_NAME.test(name.name)
          ) {
            context.report({ node: name, messageId: "drawnVoice" });
          }
        };
        return {
          FunctionDeclaration(node) {
            reportName(node.id);
          },
          ImportSpecifier(node) {
            const imported = getImportedName(node);
            if (imported !== null && WAVE_ICON.test(imported)) {
              context.report({ node, messageId: "waveIcon" });
            }
          },
          JSXAttribute(node) {
            if (jsxName(node.name) !== "className") {
              return;
            }
            const drawn = everyNode(node.value).some((part) => {
              const text = staticStringValue(part);
              return (
                text !== null &&
                classTokens(text).some((token) =>
                  WAVE_CLASS.test(classBaseName(token)),
                )
              );
            });
            if (drawn) {
              context.report({ node, messageId: "drawnVoice" });
            }
          },
          JSXElement(node) {
            const { openingElement } = node;
            const isMeter =
              jsxName(openingElement.name) === "meter" ||
              openingElement.attributes.some(
                (attribute) =>
                  attribute.type === "JSXAttribute" &&
                  jsxName(attribute.name) === "role" &&
                  staticStringValue(attribute.value) === "meter",
              );
            if (!isMeter) {
              return;
            }
            const drawsDots = everyNode(node).some(
              (part) =>
                part.type === "JSXOpeningElement" &&
                jsxName(part.name) === VOICE_DRAWING,
            );
            if (!drawsDots) {
              context.report({
                node: openingElement,
                messageId: "drawnVoice",
              });
            }
          },
          VariableDeclarator(node) {
            reportName(node.id);
          },
        };
      },
    },
  },
} satisfies Plugin;
