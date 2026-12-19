import React, { useCallback, useRef, useState } from "react";

import { fetchWithTimeout } from "@stll/fetch";
import { createEmptyDocument, DocxEditor } from "@stll/folio-react";
import type {
  Document as FolioDocument,
  DocxEditorRef,
  EditorMode,
} from "@stll/folio-react";
import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { EyeIcon, MinusIcon, PenLineIcon, PlusIcon } from "@stll/ui/icons";
import { Separator } from "@stll/ui/separator";

const FIXTURE_TIMEOUT_MS = 15_000;
const ZOOM_MIN = 0.25;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
const ZOOM_INITIAL = 1;

function clampZoom(zoom: number): number {
  return Math.min(Math.max(zoom, ZOOM_MIN), ZOOM_MAX);
}

declare global {
  var __folioPlayground:
    | {
        getEditorRef: () => DocxEditorRef | null;
      }
    | undefined;
}

function createLargeDocument(paragraphCount: number): FolioDocument {
  const document = createEmptyDocument();
  const paragraphs: FolioDocument["package"]["document"]["content"] = [];

  for (let i = 0; i < paragraphCount; i += 1) {
    paragraphs.push({
      type: "paragraph",
      content: [
        {
          type: "run",
          content: [
            {
              type: "text",
              text: `Performance paragraph ${i + 1}: This legal drafting fixture provides enough body text to exercise paged layout measurement.`,
            },
          ],
          formatting: {
            fontSize: 22,
            fontFamily: {
              ascii: "Arial",
              hAnsi: "Arial",
            },
          },
        },
      ],
      formatting: {
        lineSpacing: 276,
      },
    });
  }

  document.package.document.content = paragraphs;
  return document;
}

// Derive the initial document + name from the ?paragraphs= / default query
// params during render. A ?file= fixture is loaded asynchronously in the effect
// below (it needs a fetch), so it seeds an empty initial state here.
function readInitialFixture(): {
  document: FolioDocument | null;
  fileName: string;
} {
  const params = new URLSearchParams(window.location.search);
  if (params.get("file")) {
    return { document: null, fileName: "Untitled.docx" };
  }
  const paragraphCount = Number(params.get("paragraphs"));
  if (Number.isInteger(paragraphCount) && paragraphCount > 0) {
    return {
      document: createLargeDocument(paragraphCount),
      fileName: `Generated ${paragraphCount} paragraphs.docx`,
    };
  }
  return { document: createEmptyDocument(), fileName: "Untitled.docx" };
}

export const App = () => {
  const editorRef = useRef<DocxEditorRef>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [initialFixture] = useState(readInitialFixture);
  const [currentDocument, setCurrentDocument] = useState<FolioDocument | null>(
    initialFixture.document,
  );
  const [documentBuffer, setDocumentBuffer] = useState<ArrayBuffer | null>(
    null,
  );
  const [fileName, setFileName] = useState(initialFixture.fileName);
  const [status, setStatus] = useState("");
  const [editorMode, setEditorMode] = useState<EditorMode>("editing");
  const [zoom, setZoom] = useState(ZOOM_INITIAL);

  // Load a ?file= fixture from /fixtures/*.docx for visual regression tests.
  //
  // The /fixtures directory is intentionally NOT committed:
  // apps/playground/public/fixtures is a git-ignored symlink into folio's
  // visual-test fixtures (packages/folio/tests/visual/fixtures in a local folio
  // checkout). Create it yourself, e.g.:
  //   ln -s <path-to-folio>/packages/folio/tests/visual/fixtures \
  //     apps/playground/public/fixtures
  // When the symlink is absent the fetch below 404s and the UI surfaces an
  // explicit "fixture not found" message rather than silently loading nothing.
  //
  // Non-fixture initial state is derived during render by readInitialFixture,
  // so no synchronous setState is needed here.
  useMountEffect(() => {
    const fixtureFile = new URLSearchParams(window.location.search).get("file");
    if (!fixtureFile) {
      return;
    }
    void (async () => {
      try {
        setStatus("Loading fixture...");
        const response = await fetchWithTimeout(`/fixtures/${fixtureFile}`, {
          timeout: { type: "total", ms: FIXTURE_TIMEOUT_MS },
        });
        if (!response.ok) {
          setStatus(
            `Fixture "${fixtureFile}" not found (HTTP ${response.status}). Is apps/playground/public/fixtures linked? See the comment in App.tsx.`,
          );
          return;
        }
        const buffer = await response.arrayBuffer();
        setCurrentDocument(null);
        setDocumentBuffer(buffer);
        setFileName(fixtureFile);
        setStatus("");
      } catch {
        setStatus("Error loading fixture");
      }
    })();
  });

  const handleNewDocument = useCallback(() => {
    setCurrentDocument(createEmptyDocument());
    setDocumentBuffer(null);
    setFileName("Untitled.docx");
    setStatus("");
  }, []);

  const handleFileSelect = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const input = event.currentTarget;
      const file = event.target.files?.[0];
      if (!file) {
        return;
      }
      try {
        setStatus("Loading...");
        const buffer = await file.arrayBuffer();
        setCurrentDocument(null);
        setDocumentBuffer(buffer);
        setFileName(file.name);
        setStatus(`Loaded ${file.name}`);
      } catch {
        setStatus("Error loading file");
      } finally {
        input.value = "";
      }
    },
    [],
  );

  const handleOpenDocument = useCallback(() => {
    const input = fileInputRef.current;
    if (!input) {
      setStatus("File picker unavailable");
      return;
    }

    input.value = "";
    input.click();
  }, []);

  const handleSave = useCallback(async () => {
    if (!editorRef.current) {
      return;
    }
    try {
      setStatus("Saving...");
      const buffer = await editorRef.current.save();
      if (buffer) {
        const blob = new Blob([buffer], {
          type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = fileName || "document.docx";
        document.body.append(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        setStatus("Saved!");
        setTimeout(() => setStatus(""), 2000);
      }
    } catch {
      setStatus("Save failed");
    }
  }, [fileName]);

  const handleError = useCallback((error: Error) => {
    setStatus(`Error: ${error.message}`);
  }, []);

  const applyZoom = useCallback((next: number) => {
    const clamped = clampZoom(next);
    setZoom(clamped);
    editorRef.current?.setZoom(clamped);
  }, []);
  const handleZoomIn = useCallback(
    () => applyZoom(zoom + ZOOM_STEP),
    [applyZoom, zoom],
  );
  const handleZoomOut = useCallback(
    () => applyZoom(zoom - ZOOM_STEP),
    [applyZoom, zoom],
  );
  const handleZoomReset = useCallback(
    () => applyZoom(ZOOM_INITIAL),
    [applyZoom],
  );

  const toggleDarkMode = useCallback(() => {
    document.documentElement.classList.toggle("dark");
  }, []);

  const trackChangesOn = editorMode === "suggesting";

  useMountEffect(() => {
    globalThis.__folioPlayground = {
      getEditorRef: () => editorRef.current,
    };
    return () => {
      globalThis.__folioPlayground = undefined;
    };
  });

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <main className="flex flex-1 overflow-hidden">
        <DocxEditor
          ref={editorRef}
          accessibleName={fileName}
          document={documentBuffer ? null : currentDocument}
          documentBuffer={documentBuffer}
          author="Folio User"
          onError={handleError}
          showToolbar={true}
          initialZoom={ZOOM_INITIAL}
          mode={editorMode}
          onModeChange={setEditorMode}
        />
      </main>

      {/* Dev controls bar */}
      <div className="border-border bg-background flex items-center gap-2 border-t px-4 py-1.5">
        <Button
          variant={trackChangesOn ? "default" : "ghost"}
          size="sm"
          onClick={() =>
            setEditorMode(trackChangesOn ? "editing" : "suggesting")
          }
        >
          <PenLineIcon />
          {trackChangesOn ? "Tracking" : "Track Changes"}
        </Button>
        <Button
          variant={editorMode === "viewing" ? "default" : "ghost"}
          size="sm"
          onClick={() =>
            setEditorMode(editorMode === "viewing" ? "editing" : "viewing")
          }
        >
          <EyeIcon />
          View Only
        </Button>

        <Separator orientation="vertical" className="h-5" />

        <Button variant="ghost" size="sm" onClick={handleOpenDocument}>
          Open
        </Button>
        <input
          ref={fileInputRef}
          aria-label="Open .docx file"
          id="file-input"
          type="file"
          accept=".docx"
          onChange={(event) => {
            handleFileSelect(event).catch(() => undefined);
          }}
          className="hidden"
        />
        <Button variant="ghost" size="sm" onClick={handleNewDocument}>
          New
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            handleSave().catch(() => undefined);
          }}
        >
          Save
        </Button>

        <Separator orientation="vertical" className="h-5" />

        <Button
          variant="ghost"
          size="sm"
          onClick={handleZoomOut}
          disabled={zoom <= ZOOM_MIN}
          disabledReason="Already at minimum zoom."
          aria-label="Zoom out"
          tooltip="Zoom out"
        >
          <MinusIcon />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleZoomReset}
          title="Reset zoom"
          className="min-w-12 font-mono text-xs"
        >
          {Math.round(zoom * 100)}%
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleZoomIn}
          disabled={zoom >= ZOOM_MAX}
          disabledReason="Already at maximum zoom."
          aria-label="Zoom in"
          tooltip="Zoom in"
        >
          <PlusIcon />
        </Button>

        <Separator orientation="vertical" className="h-5" />

        <Button variant="ghost" size="sm" onClick={toggleDarkMode}>
          ◐
        </Button>

        {status && (
          <span className="text-muted-foreground text-xs">{status}</span>
        )}
        <span className="text-muted-foreground ml-auto font-mono text-xs">
          {fileName}
        </span>
      </div>
    </div>
  );
};

import.meta.hot.accept();
