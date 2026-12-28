import { useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";

import {
  EditorController,
  EditorModel,
  EditorView,
  LocalHistoryStrategy,
  OffsetRange,
  Selection,
  type SelectionRect,
  StringValue,
} from "@vscode/markdown-editor";
import { createEffect, observableValue } from "@vscode/observables";
import { panic } from "better-result";
// The editor takes keyboard input through the EditContext API, which WebKit and
// Gecko do not ship yet. The polyfill installs itself only when the API is
// missing, so Chromium keeps the native path.
import "@neftaly/editcontext-polyfill";

import { useDebouncedCallback, useExternalSyncEffect } from "@stll/ui/effects";
import { COMMENT_MARK, textMarkBoxClass } from "@stll/ui/text-mark";
import { useLatest } from "@stll/ui/use-latest";
import { cn } from "@stll/ui/utils";

import "@vscode/markdown-editor/editor.css";
import "@vscode/markdown-editor/themes/vscode-default.css";
import "katex/dist/katex.min.css";

import "./markdown-hybrid-editor.css";

// Coalesce keystrokes before emitting upward: hosts persist on every change.
const EMIT_DELAY_MS = 400;

/** Measured anew after each of them: far off, a passage is only estimated. */
const REVEAL_FRAMES = 3;

/** Scrolls to a rect of the engine's, which the browser cannot scroll to. */
const revealRects = (
  view: EditorView,
  read: () => SelectionRect | undefined,
) => {
  const marker = view.element.ownerDocument.createElement("div");
  marker.className = "pointer-events-none absolute";
  const overlay = view.mountOverlay(marker, "below-selection");
  const step = (framesLeft: number) => {
    const rect = marker.isConnected ? read() : undefined;
    if (rect !== undefined) {
      Object.assign(marker.style, {
        left: `${String(rect.x)}px`,
        top: `${String(rect.y)}px`,
        height: `${String(rect.height)}px`,
      });
      marker.scrollIntoView({ block: "center", inline: "nearest" });
    }
    if (framesLeft === 0 || rect === undefined) {
      overlay.dispose();
      return;
    }
    requestAnimationFrame(() => step(framesLeft - 1));
  };
  step(REVEAL_FRAMES);
};

/** Calls back when the page moves what the editor shows. */
const followOnPage = (host: HTMLElement, moved: () => void) => {
  const doc = host.ownerDocument;
  const scroll = (event: Event) => {
    if (event.target instanceof Node && event.target.contains(host)) {
      moved();
    }
  };
  doc.addEventListener("scroll", scroll, true);
  doc.defaultView?.addEventListener("resize", moved);
  return () => {
    doc.removeEventListener("scroll", scroll, true);
    doc.defaultView?.removeEventListener("resize", moved);
  };
};

/** One rect round the lines, moved from the engine's origin to the page's. */
const boundsOf = (lines: readonly SelectionRect[], origin: DOMRect) => {
  let bounds: DOMRect | null = null;
  for (const line of lines) {
    const left = Math.min(origin.left + line.x, bounds?.left ?? Infinity);
    const top = Math.min(origin.top + line.y, bounds?.top ?? Infinity);
    const right = origin.left + line.x + line.width;
    const bottom = origin.top + line.y + line.height;
    bounds = new DOMRect(
      left,
      top,
      Math.max(right, bounds?.right ?? -Infinity) - left,
      Math.max(bottom, bounds?.bottom ?? -Infinity) - top,
    );
  }
  return bounds;
};

/** Paints one line of a marked passage. */
const markOver = (
  doc: Document,
  rect: SelectionRect,
  state: MarkdownHighlight["state"],
) => {
  const mark = doc.createElement("span");
  mark.className = cn("absolute", textMarkBoxClass({ ...COMMENT_MARK, state }));
  Object.assign(mark.style, {
    left: `${String(rect.x)}px`,
    top: `${String(rect.y)}px`,
    width: `${String(rect.width)}px`,
    height: `${String(rect.height)}px`,
  });
  return mark;
};

const isSameRect = (one: DOMRect | null, other: DOMRect | null) =>
  one === other ||
  (one !== null &&
    other !== null &&
    one.x === other.x &&
    one.y === other.y &&
    one.width === other.width &&
    one.height === other.height);

/** Strips every rendered `<img>` under `root` whose source the host refuses. */
const enforceImagePolicy = (
  root: HTMLElement,
  allowsImageSource: (src: string | null) => boolean,
) => {
  for (const img of root.querySelectorAll("img")) {
    if (!allowsImageSource(img.getAttribute("src"))) {
      img.removeAttribute("src");
    }
  }
};

type SourceRange = { start: number; end: number };

/** A passage to mark; `active` is the one the reader is being shown. */
export type MarkdownHighlight = SourceRange & { state: "active" | "rest" };

/** Where the active passage stands on the page, every line of it. */
export type MarkdownHighlightPlace = {
  doc: Document;
  host: HTMLElement;
  /** In viewport coordinates. */
  rect: DOMRect;
};

export type MarkdownSelection = {
  /** The selected source. */
  text: string;
  start: number;
  end: number;
  anchorRect: DOMRect;
  doc: Document;
  host: HTMLElement;
  clear: () => void;
};

export type MarkdownHybridEditorHandle = {
  /** Inspect pending edits without flushing or locking the editor. */
  currentMarkdown: () => string;
  /** Flush the current source and lock input before publication begins. */
  captureForSave: () => string;
  /** Replace the source without allowing a pending edit to reappear later. */
  resetMarkdown: (markdown: string) => void;
  /** Brings a passage of the source into view. */
  revealRange: (range: SourceRange) => void;
};

export type MarkdownHybridEditorProps = {
  ref?: Ref<MarkdownHybridEditorHandle> | undefined;
  /** The markdown to edit. Read once per mount; the editor owns its state after
   * that (the host keys the component per file to force a reload on switch). */
  markdown: string;
  /** Fired with the current markdown on every edit; debounced by default. */
  onMarkdownChange: (markdown: string) => void;
  /** Called once the text is on the page, after the engine has loaded. */
  onReady?: (() => void) | undefined;
  /** The editor region's accessible name, in the member's language. */
  label: string;
  /**
   * Opens a link the user activates. The host decides how, or that links do
   * not open at all: left to itself, the engine would navigate to any url the
   * document names.
   */
  onOpenLink: (url: string) => void;
  /** Manual-save hosts need immediate changes for unsaved-work guards. */
  changeEmission?: "debounced" | "immediate";
  /**
   * Which image sources the rendered (inactive) blocks may fetch; any other
   * source is stripped, so opening a document cannot trigger an outbound
   * request driven by its content. Every host decides explicitly.
   *
   * Decided at mount, like `markdown`: the engine builds image elements
   * directly from source urls with no per-render hook, so this is enforced by
   * watching the mounted DOM rather than by filtering source text. A host
   * that needs a different policy must remount with a different `key`.
   */
  allowsImageSource: (src: string | null) => boolean;
  readOnly?: boolean;
  /** Shown in place of the text while there is none, in the member's language. */
  placeholder?: string | undefined;
  /**
   * Text to diff against. Setting it puts the editor in diff mode: `markdown`
   * stays the editable document while the baseline's removed and changed blocks
   * render as read-only decorations. Clearing it returns to plain rendering.
   */
  baseline?: string | undefined;
  /** Finds the passages to mark, asked again whenever the source changes. */
  findHighlights?:
    ((markdown: string) => readonly MarkdownHighlight[]) | undefined;
  /** Told whenever the active passage moves; null once there is none. */
  onActiveHighlight?:
    ((place: MarkdownHighlightPlace | null) => void) | undefined;
  onRangeSelection?:
    ((selection: MarkdownSelection | null) => void) | undefined;
  className?: string;
};

type EditorPlaceholderProps = {
  model: EditorModel;
  text: string | undefined;
};

/** The hint over an empty document, gone with its first character. */
const EditorPlaceholder = ({ model, text }: EditorPlaceholderProps) => {
  const [isEmpty, setIsEmpty] = useState(
    () => model.sourceText.get().value === "",
  );
  useExternalSyncEffect(() => {
    const subscription = createEffect((reader) => {
      setIsEmpty(model.sourceText.read(reader).value === "");
    });
    return () => {
      subscription.dispose();
    };
  }, [model]);
  if (text === undefined || !isEmpty) {
    return null;
  }
  return (
    <p className="markdown-editor-placeholder" dir="auto">
      {text}
    </p>
  );
};

/**
 * Hybrid markdown editor: the raw markdown string is the single source of
 * truth, blocks that touch the selection show their syntax markers, every other
 * block renders formatted. There is no lossy round-trip through a rich-text
 * document model, so frontmatter, HTML comments, and unusual constructs survive
 * editing byte-for-byte.
 *
 * Generic: it edits a plain markdown string and emits changes. Domain-specific
 * concerns (skill frontmatter, workspace file persistence) live in the host,
 * and so does what only the host can decide: the editor's label, how a link
 * opens and which images may load.
 */
export const MarkdownHybridEditor = ({
  ref,
  markdown,
  onMarkdownChange,
  onReady,
  label,
  onOpenLink,
  changeEmission = "debounced",
  allowsImageSource,
  readOnly = false,
  placeholder,
  baseline,
  findHighlights,
  onActiveHighlight,
  onRangeSelection,
  className,
}: MarkdownHybridEditorProps) => {
  const hostRef = useRef<HTMLDivElement>(null);
  // The model is a plain object, so it can be created during render; the view
  // and controller touch the DOM and are created on mount.
  const [model] = useState(() => {
    const created = new EditorModel();
    created.replaceSourceText(new StringValue(markdown));
    return created;
  });
  const viewRef = useRef<EditorView | null>(null);
  const [hostReadOnly] = useState(() =>
    observableValue("markdown host read-only", readOnly),
  );
  const emit = useDebouncedCallback(onMarkdownChange, EMIT_DELAY_MS);
  // The engine and its subscriptions outlive the render that created them, so
  // they call the host's latest callbacks through these refs.
  const publishChange = useLatest((text: string) => {
    switch (changeEmission) {
      case "debounced":
        emit(text);
        return;
      case "immediate":
        onMarkdownChange(text);
        return;
      default:
        changeEmission satisfies never;
        panic("Unhandled markdown change emission mode");
    }
  });
  const selectionHandler = useLatest(onRangeSelection);
  const observeSelection = onRangeSelection !== undefined;
  const activeHandler = useLatest(onActiveHighlight);
  // Outlives the effect below, which starts anew with every other finder.
  const activeRect = useRef<DOMRect | null>(null);
  const openLink = useLatest(onOpenLink);
  const ready = useLatest(onReady);
  const [mountChoices] = useState(() => ({ allowsImageSource }));
  useImperativeHandle(ref, () => ({
    currentMarkdown: () => model.sourceText.get().value,
    captureForSave: () => {
      hostReadOnly.set(true, undefined);
      model.readonlyMode.set(true, undefined);
      emit.flush();
      return model.sourceText.get().value;
    },
    resetMarkdown: (nextMarkdown) => {
      emit.cancel();
      model.replaceSourceText(new StringValue(nextMarkdown));
      // Replacing the model notifies its subscription synchronously, which
      // schedules a new emission. Reset publishes immediately instead.
      emit.cancel();
      onMarkdownChange(nextMarkdown);
    },
    revealRange: ({ start, end }) => {
      const view = viewRef.current;
      if (view !== null) {
        revealRects(view, () =>
          view.rangeRects(OffsetRange.fromTo(start, end)).get().at(0),
        );
      }
    },
  }));

  // Set up once per mount: every dependency below keeps its identity for the
  // editor's life, and the engine owns its state after the seed. Later values
  // reach the engine through the latest-value refs above and the sync effects
  // below.
  useExternalSyncEffect(() => {
    const { allowsImageSource: allowsSource } = mountChoices;
    const host = hostRef.current;
    if (!host) {
      panic("markdown editor host is not mounted");
    }
    const view = new EditorView(model, {
      classNames: ["md-theme-vscode-default", "md-theme-stella"],
      // The host owns permissions and publication locking.
      showReadonlyToggle: false,
      onOpenLink: (url) => {
        openLink.current(url);
      },
      onToggleCheckbox: (item, checked) => {
        model.setTaskCheckboxChecked(item, checked);
      },
    });
    // The engine builds each image element's `src` straight from the source url
    // and exposes no render hook to intercept it, so a source outside the policy
    // is cleared off the DOM instead. Timing is what makes that effective: the
    // constructor assigns those urls synchronously, and the browser only starts
    // an image request at the microtask checkpoint after the current task, so
    // clearing the attribute in this same task means no request is issued. The
    // pass runs on the constructed element and again after the append, covering
    // content the engine renders at either point; the observer then covers every
    // later block (re)render.
    //
    // Filtering the markdown text instead would be simpler but wrong here: this
    // is an editor, and the filtered text is what the model would emit on the
    // next keystroke, so the document would silently lose image destinations the
    // user never touched.
    enforceImagePolicy(view.element, allowsSource);
    const imageObserver = new MutationObserver(() => {
      enforceImagePolicy(host, allowsSource);
    });
    imageObserver.observe(host, {
      attributeFilter: ["src"],
      childList: true,
      subtree: true,
    });
    host.append(view.element);
    enforceImagePolicy(host, allowsSource);
    const controller = new EditorController(model, view, {
      historyStrategy: new LocalHistoryStrategy(model),
    });
    const readonlySubscription = createEffect((reader) => {
      if (hostReadOnly.read(reader) && !model.readonlyMode.read(reader)) {
        // Engine commands may toggle its mode; a host lock is authoritative.
        model.readonlyMode.set(true, undefined);
      }
    });
    viewRef.current = view;
    ready.current?.();
    // Seeded content must not read as an edit; only later changes emit.
    let lastEmitted = model.sourceText.get().value;
    const subscription = createEffect((reader) => {
      const text = model.sourceText.read(reader).value;
      if (text !== lastEmitted) {
        lastEmitted = text;
        publishChange.current(text);
      }
    });
    return () => {
      // A pending debounced edit would otherwise be lost on tab switch.
      emit.flush();
      imageObserver.disconnect();
      viewRef.current = null;
      subscription.dispose();
      readonlySubscription.dispose();
      controller.dispose();
      view.dispose();
      view.element.remove();
    };
  }, [emit, hostReadOnly, model, mountChoices, openLink, publishChange, ready]);

  // Pushes the host's lock into the engine whenever it changes.
  useExternalSyncEffect(() => {
    hostReadOnly.set(readOnly, undefined);
    model.readonlyMode.set(readOnly, undefined);
  }, [hostReadOnly, model, readOnly]);

  useExternalSyncEffect(() => {
    model.baseline.set(
      baseline === undefined ? undefined : new StringValue(baseline),
      undefined,
    );
  }, [model, baseline]);

  useExternalSyncEffect(() => {
    const view = viewRef.current;
    const host = hostRef.current;
    if (!view || !host || !observeSelection) {
      return undefined;
    }
    // Someone typing keeps their cursor, at the end of what was selected.
    const clear = () => {
      const range = model.selection.get()?.range;
      model.selection.set(
        range === undefined || model.readonlyMode.get()
          ? undefined
          : Selection.collapsed(range.endExclusive),
        undefined,
      );
    };
    const publish = () => {
      const range = model.selection.get()?.range;
      const caret = view.caretRect.get();
      if (
        model.isSelecting.get() ||
        model.selectionSource.get() !== "user" ||
        !range ||
        range.isEmpty ||
        !caret
      ) {
        selectionHandler.current?.(null);
        return;
      }
      const origin = view.overlayContainer.getBoundingClientRect();
      const anchorRect = new DOMRect(
        origin.left + caret.x,
        origin.top + caret.y,
        caret.width,
        caret.height,
      );
      selectionHandler.current?.({
        doc: host.ownerDocument,
        host,
        anchorRect,
        start: range.start,
        end: range.endExclusive,
        text: model.sourceText
          .get()
          .value.slice(range.start, range.endExclusive),
        clear,
      });
    };
    const subscription = createEffect((reader) => {
      model.isSelecting.read(reader);
      model.selectionSource.read(reader);
      model.selection.read(reader);
      view.caretRect.read(reader);
      publish();
    });
    const stopFollowing = followOnPage(host, publish);
    return () => {
      subscription.dispose();
      stopFollowing();
    };
  }, [model, selectionHandler, observeSelection]);

  // The engine draws its own caret, which the browser does not bring into view
  // as text is typed. A marker on the caret does, within the scroll padding of
  // whatever scrolls around the editor.
  useExternalSyncEffect(() => {
    const view = viewRef.current;
    const host = hostRef.current;
    if (!view || !host) {
      return undefined;
    }
    const marker = host.ownerDocument.createElement("div");
    marker.className = "pointer-events-none absolute";
    const overlay = view.mountOverlay(marker, "below-selection");
    let frame = 0;
    const reveal = () => {
      const caret = view.caretRect.get();
      if (!caret || model.isSelecting.get()) {
        return;
      }
      Object.assign(marker.style, {
        left: `${String(caret.x)}px`,
        top: `${String(caret.y)}px`,
        height: `${String(caret.height)}px`,
      });
      marker.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reveal);
    };
    host.addEventListener("keydown", follow, { capture: true });
    return () => {
      cancelAnimationFrame(frame);
      host.removeEventListener("keydown", follow, { capture: true });
      overlay.dispose();
    };
  }, [model]);

  useExternalSyncEffect(() => {
    const view = viewRef.current;
    const host = hostRef.current;
    if (!view || !host || findHighlights === undefined) {
      return undefined;
    }
    const layer = view.element.ownerDocument.createElement("div");
    layer.className = "pointer-events-none absolute inset-0";
    const overlay = view.mountOverlay(layer, "below-selection");
    let source: string | undefined;
    let marked: {
      rects: ReturnType<typeof view.rangeRects>;
      state: MarkdownHighlight["state"];
    }[] = [];
    const publishActive = () => {
      const lines = marked
        .filter(({ state }) => state === "active")
        .flatMap(({ rects }) => [...rects.get()]);
      const rect = boundsOf(
        lines,
        view.overlayContainer.getBoundingClientRect(),
      );
      if (isSameRect(rect, activeRect.current)) {
        return;
      }
      activeRect.current = rect;
      activeHandler.current?.(
        rect === null ? null : { doc: host.ownerDocument, host, rect },
      );
    };
    const paint = createEffect((reader) => {
      const marks = layer.ownerDocument.createDocumentFragment();
      const text = model.sourceText.read(reader).value;
      if (text !== source) {
        source = text;
        marked = findHighlights(text).map(({ start, end, state }) => ({
          rects: view.rangeRects(OffsetRange.fromTo(start, end)),
          state,
        }));
      }
      for (const { rects, state } of marked) {
        for (const rect of rects.read(reader)) {
          marks.append(markOver(layer.ownerDocument, rect, state));
        }
      }
      layer.replaceChildren(marks);
      publishActive();
    });
    const stopFollowing = followOnPage(host, publishActive);
    return () => {
      stopFollowing();
      paint.dispose();
      overlay.dispose();
    };
  }, [activeHandler, findHighlights, model]);

  return (
    <div
      aria-label={label}
      // Markdown source is a left-to-right document even under an RTL locale:
      // syntax markers, caret movement, and block layout must not mirror.
      dir="ltr"
      className={cn(
        "markdown-hybrid-editor relative min-h-0 flex-1 overflow-y-auto",
        className,
      )}
      ref={hostRef}
      role="region"
    >
      <EditorPlaceholder model={model} text={placeholder} />
    </div>
  );
};
