import { useRef, useState } from "react";
import type { RefObject } from "react";

import { Result } from "better-result";
import { IntlProvider } from "use-intl";
import type { AbstractIntlMessages } from "use-intl";

import {
  peopleNamedIn,
  placeOfComment,
} from "@stll/api-contract/document-comment";
import type { NamedPerson } from "@stll/api-contract/document-comment";
import { DocxEditor } from "@stll/folio-react";
import type { DocxEditorRef } from "@stll/folio-react";
import ar from "@stll/folio-react/messages/ar";
import cs from "@stll/folio-react/messages/cs";
import de from "@stll/folio-react/messages/de";
import en from "@stll/folio-react/messages/en";
import es from "@stll/folio-react/messages/es";
import et from "@stll/folio-react/messages/et";
import fr from "@stll/folio-react/messages/fr";
import hu from "@stll/folio-react/messages/hu";
import it from "@stll/folio-react/messages/it";
import lt from "@stll/folio-react/messages/lt";
import lv from "@stll/folio-react/messages/lv";
import pl from "@stll/folio-react/messages/pl";
import ptBR from "@stll/folio-react/messages/pt-BR";
import sk from "@stll/folio-react/messages/sk";
import { resolveUiLocale } from "@stll/locales";
import type { UiLocale } from "@stll/locales";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";

import { CommentInput, CommentInputContext } from "./comment-input";
import type {
  CommentDrafts,
  CommentPeople,
  CommentPeopleWords,
} from "./comment-people";
import type { DocumentMode, EditSource } from "./edit-transfer";
import type { FindRequest, ReportFind } from "./find";

import "@stll/folio-react/editor.css";

import { bundledFontUrl } from "@/components/dom-theme";

import { FOLIO_FONT_FACES } from "./folio-fonts.gen";
import { docxZoomTarget } from "./zoom";

/** folio's own words in every language the app ships. */
const FOLIO_CATALOGS = {
  ar,
  cs,
  de,
  en,
  es,
  et,
  fr,
  hu,
  it,
  lt,
  lv,
  pl,
  "pt-BR": ptBR,
  sk,
} as const satisfies Record<UiLocale, typeof en>;

/**
 * Declares folio's faces from the bundled font files. Metro drops the
 * `url()` sources of the @font-face rules in folio's stylesheet, so without
 * these a Calibri document would lay out in a system font's metrics.
 */
let fontsDeclared = false;

const declareFolioFonts = () => {
  if (fontsDeclared) {
    return;
  }
  fontsDeclared = true;
  const rules = FOLIO_FONT_FACES.flatMap((face) => {
    const url = bundledFontUrl(face.source);
    return url === null
      ? []
      : [
          `@font-face{font-family:${JSON.stringify(face.family)};font-style:${face.style};font-weight:${String(face.weight)};font-display:block;src:url(${JSON.stringify(url)}) format("woff2");unicode-range:${face.unicodeRange};}`,
        ];
  });
  const style = document.createElement("style");
  style.textContent = rules.join("\n");
  document.head.append(style);
};

/**
 * Auxiliary errors that do not prevent Folio from rendering the document.
 * In Expo's offline DOM bundle, on-demand hyphenation dictionaries fetched
 * via `import.meta.url` fail to load; Folio still lays out the pages cleanly
 * without automatic hyphenation.
 */
const isNonFatalFolioError = (error: Error): boolean =>
  error.name === "HyphenationDictionaryError" ||
  ("_tag" in error && error._tag === "HyphenationDictionaryError");

const COMMENT_COMPONENTS = { CommentComposerInput: CommentInput } as const;

/** What the app does for the document's comments, across the bridge. */
export type DocumentCommentHost = {
  words: CommentPeopleWords;
  listPeople: () => Promise<CommentPeople>;
  /** A comment that names people was written in the page. */
  onNamed: (commentId: number, people: NamedPerson[]) => void;
  /** The comment to show once the page is up, by its `w14:paraId`. */
  shown: string | null;
  /** That comment is on screen, or the document no longer has it. */
  onPlaced: (found: boolean) => void;
};

type UseShownCommentOptions = {
  comments: DocumentCommentHost | null;
  editor: RefObject<DocxEditorRef | null>;
  loaded: boolean;
};

/** Shows the comment the document was opened for, once; answers the attempt to
 *  make when folio's editor is up. */
const useShownComment = ({
  comments,
  editor,
  loaded,
}: UseShownCommentOptions) => {
  // Asked for once the page is painted, answered once its text can be found.
  const commentPlaced = useRef(false);
  const showComment = useLatestCallback(() => {
    const current = editor.current;
    const shown = comments?.shown ?? null;
    if (
      comments === null ||
      shown === null ||
      commentPlaced.current ||
      !loaded ||
      current === null
    ) {
      return;
    }
    if (!current.getEditorRef()?.getView()) {
      current.ensureEditorView({ focus: false });
      return;
    }
    commentPlaced.current = true;
    const place = placeOfComment(
      {
        anchors: current.getCommentAnchors(),
        comments: current.getDocument()?.package.document.comments,
      },
      shown,
    );
    comments.onPlaced(place.type !== "gone");
    if (place.type === "gone") {
      return;
    }
    if (place.type === "text") {
      current.highlightPassage({ blockId: place.blockId, text: place.quote });
    }
    current.setCommentsPanelOpen(true);
  });
  useExternalSyncEffect(() => {
    if (loaded) {
      showComment();
    }
  }, [loaded, showComment]);
  return showComment;
};

/** How long typing pauses before the edits are saved. */
const SAVE_PAUSE_MS = 1500;

/**
 * A Word document laid out in pages by folio, as the web shows it, `zoom`
 * times the width folio fits the page to. The native mode picker controls
 * when folio may take over selection from WebKit.
 */
export const DocxPages = ({
  bytes,
  clearance,
  comments,
  fileName,
  locale,
  zoom,
  mode,
  find,
  onFound,
  saveRequest,
  onEditDirty,
  onSaved,
  onReady,
  onFailed,
}: {
  bytes: Uint8Array;
  clearance: number;
  /** Null where the document is only read, as in a chat. */
  comments: DocumentCommentHost | null;
  /** The document's name, which folio gives its editor as accessible name. */
  fileName: string;
  locale: string;
  /** The page's width as a factor of folio's fit (see ./zoom.ts). */
  zoom: number;
  mode: DocumentMode;
  find: FindRequest;
  onFound: ReportFind;
  /** Changes to ask for the edits now; such a save ends the editing. */
  saveRequest: number;
  onEditDirty: (generation: number) => void;
  onSaved: (
    edit: EditSource,
    final: boolean,
    generation: number,
  ) => Promise<boolean>;
  onReady: () => void;
  onFailed: (message: string) => void;
}) => {
  const editable = mode !== "viewing";
  const [uiLocale] = useState(() => resolveUiLocale(locale) ?? "en");
  // folio's own catalogue, not the app's: this provider serves folio alone.
  const messages: AbstractIntlMessages = FOLIO_CATALOGS[uiLocale];

  const editor = useRef<DocxEditorRef>(null);
  // Edits not yet handed to `onSaved`, and the save in flight.
  const dirty = useRef(false);
  const generation = useRef(0);
  const saving = useRef<Promise<void>>(Promise.resolve());
  const pause = useRef<ReturnType<typeof setTimeout> | null>(null);

  const saveOnce = async (final: boolean) => {
    const edit = dirty.current
      ? ({
          type: "changed",
          serialize: async () => await editor.current?.save(),
        } as const)
      : ({ type: "unchanged" } as const);
    dirty.current = false;
    if (
      !(await onSaved(edit, final, generation.current)) &&
      edit.type === "changed"
    ) {
      dirty.current = true;
    }
  };

  // Saves wait for one another; a failed one leaves the edits to the next.
  const save = (final: boolean) => {
    if (pause.current !== null) {
      clearTimeout(pause.current);
      pause.current = null;
    }
    saving.current = saving.current
      .then(async () => await saveOnce(final))
      .catch((error: unknown) => {
        dirty.current = true;
        onFailed(String(error));
      });
  };
  const saveAsked = useLatestCallback(() => {
    save(true);
  });

  const changed = () => {
    // One bridge message per batch, including edits made while an older
    // snapshot is being serialized or uploaded.
    if (!dirty.current) {
      dirty.current = true;
      generation.current++;
      onEditDirty(generation.current);
    }
    if (pause.current !== null) {
      clearTimeout(pause.current);
    }
    pause.current = setTimeout(() => {
      pause.current = null;
      save(false);
    }, SAVE_PAUSE_MS);
  };

  const askedToSave = useRef(saveRequest);
  useExternalSyncEffect(() => {
    if (saveRequest !== askedToSave.current) {
      askedToSave.current = saveRequest;
      saveAsked();
    }
  }, [saveRequest, saveAsked]);

  useMountEffect(() => () => {
    if (pause.current !== null) {
      clearTimeout(pause.current);
    }
  });
  // folio's fit over the width it fitted, read once, while folio still
  // fits the page itself: at the first paint, or else at the first zoom.
  const fitPerPixel = useRef<number | null>(null);
  const [width, setWidth] = useState(
    () => document.documentElement.clientWidth,
  );
  const zoomed = useRef(false);

  const readFit = () => {
    const fitted = editor.current?.getZoom();
    if (
      fitPerPixel.current === null &&
      !zoomed.current &&
      fitted !== undefined
    ) {
      fitPerPixel.current = fitted / document.documentElement.clientWidth;
    }
  };

  const [loaded, setLoaded] = useState(false);
  const previous = useRef<FindRequest>({ query: "", step: 0 });
  const reportFailure = useLatestCallback(() => onFound(find, null));
  const { query, step } = find;
  useExternalSyncEffect(() => {
    const current = editor.current;
    if (!loaded || current === null) {
      return;
    }
    const before = previous.current;
    previous.current = { query, step };
    const outcome = Result.try(() => {
      if (query === "") {
        current.clearFind();
      } else if (before.query !== query) {
        current.find(query);
      } else if (step > before.step) {
        current.findNext();
      } else if (step < before.step) {
        current.findPrevious();
      }
    });
    if (outcome.isErr()) {
      reportFailure();
    }
  }, [loaded, query, step, reportFailure]);

  const draftsRef = useRef<CommentDrafts>(new Map());
  const showComment = useShownComment({ comments, editor, loaded });

  const painted = useLatestCallback(() => {
    setLoaded(true);
    readFit();
    onReady();
  });

  useMountEffect(() => {
    const resized = () => {
      setWidth(document.documentElement.clientWidth);
    };
    window.addEventListener("resize", resized);
    return () => {
      window.removeEventListener("resize", resized);
    };
  });

  const applyZoom = useLatestCallback((atWidth: number, atZoom: number) => {
    readFit();
    const target = docxZoomTarget({
      fitPerPixel: fitPerPixel.current,
      width: atWidth,
      zoom: atZoom,
      zoomed: zoomed.current,
    });
    if (target === null) {
      return;
    }
    zoomed.current = true;
    editor.current?.setZoom(target);
  });

  useExternalSyncEffect(() => {
    applyZoom(width, zoom);
  }, [width, zoom, applyZoom]);

  useMountEffect(() => {
    declareFolioFonts();
    // Folio can finish layout before this effect runs. The page itself
    // signals readiness, even when WebKit has paused animation frames.
    let waiting = true;
    const check = () => {
      if (waiting && document.querySelector(".layout-page") !== null) {
        waiting = false;
        observer.disconnect();
        painted();
      }
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    queueMicrotask(check);
    return () => {
      waiting = false;
      observer.disconnect();
    };
  });

  return (
    <IntlProvider locale={uiLocale} messages={messages}>
      <div
        // A DOM bundle does not inherit React Native's utility styles. A
        // definite height lets folio's inner scroll pane shrink to the screen.
        style={{ height: "100%" }}
        data-mobile-docx=""
        data-reading={!editable || undefined}
        onMouseDownCapture={
          editable
            ? undefined
            : (event) => {
                // Folio cancels mousedown to paint its own selection. WebKit needs
                // the default gesture to display handles and the system copy menu.
                event.stopPropagation();
              }
        }
        onContextMenuCapture={
          editable ? undefined : (event) => event.stopPropagation()
        }
      >
        <style>{`
          /* Scroll beneath the floating controls. Only the end of the document
             needs space for them, including when a search scrolls into view. */
          [data-mobile-docx] [data-folio-scroll] {
            padding-block-end: ${String(clearance)}px;
            scroll-padding-block-end: ${String(clearance)}px;
          }
          [data-reading] .layout-page, [data-reading] .layout-page * {
            -webkit-touch-callout: default;
            -webkit-user-select: text !important;
            user-select: text !important;
          }
        `}</style>
        <CommentInputContext
          value={
            comments === null
              ? null
              : {
                  draftsRef,
                  listPeople: comments.listPeople,
                  words: comments.words,
                }
          }
        >
          <DocxEditor
            accessibleName={fileName}
            {...(comments === null ? {} : { components: COMMENT_COMPONENTS })}
            onEditorViewReady={showComment}
            onCommentSubmitted={({ commentId, text }) => {
              const people = peopleNamedIn(draftsRef.current.values(), text);
              if (people.length > 0) {
                comments?.onNamed(commentId, people);
              }
            }}
            autoOpenReviewSidebar={false}
            documentBuffer={bytes}
            enableWheelZoom={false}
            initialZoom="fit-width"
            mode={mode}
            onFindResultChange={(result) => {
              if (find.query !== "" && result !== null) {
                onFound(find, {
                  index: result.currentIndex,
                  total: result.totalCount,
                  truncated: false,
                });
              }
            }}
            onError={(error: Error) => {
              if (isNonFatalFolioError(error)) {
                return;
              }
              onFailed(error.message);
            }}
            {...(editable ? { onChange: changed } : {})}
            readOnly={!editable}
            ref={editor}
            showHeaderFooterEditing={false}
            showPrintButton={false}
            showReviewControls={false}
            showToolbar={false}
            showZoomControl={false}
          />
        </CommentInputContext>
      </div>
    </IntlProvider>
  );
};
