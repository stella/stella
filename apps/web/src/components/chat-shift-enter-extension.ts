import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";

/**
 * Hands Shift+Enter from a keyboard with a real Shift key to the key handlers
 * at once, with its modifiers.
 *
 * On touch devices ProseMirror lets the browser act on Enter and replays it
 * later as a synthetic keydown without modifiers, so Shift+Enter would reach
 * the handlers as a plain Enter, which sends. It does so because preventing
 * Enter confuses an on-screen keyboard; that does not apply here. The key is
 * also prevented, so the browser adds no second break of its own.
 *
 * `shiftKey` alone is not enough: iOS sets it on an on-screen Enter while the
 * keyboard capitalizes the next letter. Only a real Shift key has a keydown.
 */
export const ChatShiftEnter = Extension.create({
  name: "chatShiftEnter",
  addProseMirrorPlugins() {
    let shiftHeld = false;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            keydown: (view, event) => {
              if (event.key === "Shift") {
                shiftHeld = true;
                return false;
              }
              // A keyup that went elsewhere leaves no Shift held here.
              shiftHeld &&= event.shiftKey;
              if (
                !shiftHeld ||
                event.key !== "Enter" ||
                event.isComposing ||
                view.composing ||
                !view.editable
              ) {
                return false;
              }
              event.preventDefault();
              view.someProp("handleKeyDown", (handle) => handle(view, event));
              return true;
            },
            keyup: (_view, event) => {
              if (event.key === "Shift") {
                shiftHeld = false;
              }
              return false;
            },
            blur: () => {
              shiftHeld = false;
              return false;
            },
          },
        },
      }),
    ];
  },
});
