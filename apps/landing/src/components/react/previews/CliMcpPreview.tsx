import {
  type CSSProperties,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";

import { OpenAILogoIcon } from "@stll/ui/brand-icons";
import { DocumentMark } from "@stll/ui/document-mark";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";
import { StellaMark } from "@stll/ui/stella-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { CLI_DEMO_TOOLS } from "../../../data/cli-demo";
import {
  openingProductStory,
  type ProductStorySceneId,
  type ProductStoryWindowId,
  type SceneWindowId,
  storyTeamsExchange,
} from "../../../data/product-story";
import type { ProductSlug } from "../../../data/products/pillars";
import { RecordedStellaScene } from "../product-story/RecordedStellaScene";

export const CliMcpPreview = ({
  backdrop = "wash",
  openingScene,
  initialScenarioId = "search",
  includeStyles = true,
  sceneId,
  showCompanions = true,
  sideWindows = true,
  windowLabels,
}: CliMcpPreviewProps) => {
  const [activeWindow, setActiveWindow] = useState(getInitialActiveWindow);
  const [hasManualWindowFocus, setHasManualWindowFocus] = useState(false);
  const [isAutoPlaying] = useState(() => sceneId === undefined);
  const [isInViewport, setIsInViewport] = useState(false);
  const [positions, setPositions] = useState<
    Record<DraggableWindow, { x: number; y: number }>
  >(() => ({
    chatgpt: { x: 0, y: 0 },
    client: { x: 0, y: 0 },
    source: { x: 0, y: 0 },
    terminal: { x: 0, y: 0 },
  }));
  const [storyFrame, setStoryFrame] = useState(0);
  const [teamsLoopFrame, setTeamsLoopFrame] = useState(0);
  const [terminalLoopFrame, setTerminalLoopFrame] = useState(0);
  const [selection, setSelection] = useState<WindowSelection | null>(null);
  const drag = useRef<DragState | null>(null);
  const selectionClearTimer = useRef<number | null>(null);
  const story = useRef<HTMLDivElement>(null);
  const initialScenarioIndex = Math.max(
    SCENARIOS.findIndex((scenario) => scenario.id === initialScenarioId),
    0,
  );
  const activeScenario =
    SCENARIOS[
      (initialScenarioIndex + (isAutoPlaying ? terminalLoopFrame : 0)) %
        SCENARIOS.length
    ] ?? SCENARIOS[0];
  const storyStep = storyFrame % STORY_PHASES.length;
  const storyPhase = STORY_PHASES.at(storyStep) ?? STORY_PHASES[0];
  const activeSceneId = sceneId ?? storyPhase.sceneId;
  // The main window's product follows the active scene; the companions are
  // fixed. One resolver so the chip, its aria-label, and the tag cannot name
  // different products for the same window.
  const slugForWindow = (window: PreviewWindow): ProductSlug =>
    window === "workspace"
      ? DISCOVER_SCENE_SLUGS[activeSceneId]
      : DISCOVER_WINDOW_SLUGS[window];
  const discoverFor = (window: PreviewWindow) => {
    if (!openingScene) {
      return undefined;
    }
    const slug = slugForWindow(window);
    return {
      slug,
      href: openingScene.productHrefs[slug],
      label: openingScene.productLabels[slug],
    };
  };
  const focusedWindow = getFocusedWindow({
    activeWindow,
    focus: storyPhase.focus,
    hasManualWindowFocus,
    isAutoPlaying,
    showCompanions,
  });

  useMountEffect(() => {
    const element = story.current;
    if (!element) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => setIsInViewport(entries.at(-1)?.isIntersecting ?? false),
      { threshold: 0.12 },
    );
    observer.observe(element);

    return () => observer.disconnect();
  });

  useExternalSyncEffect(() => {
    if (
      !isAutoPlaying ||
      !isInViewport ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setStoryFrame((currentFrame) => currentFrame + 1);
    }, storyPhase.durationMs);

    return () => window.clearTimeout(timeout);
  }, [isAutoPlaying, isInViewport, storyPhase.durationMs, storyPhase.id]);

  const loopCompanions = isInViewport && showCompanions && !openingScene;
  useExternalSyncEffect(() => {
    if (
      !loopCompanions ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return undefined;
    }

    const durationMs = teamsLoopFrame % 2 === 0 ? 1600 : 5000;
    const timeout = window.setTimeout(() => {
      setTeamsLoopFrame((currentFrame) => currentFrame + 1);
    }, durationMs);

    return () => window.clearTimeout(timeout);
  }, [loopCompanions, teamsLoopFrame]);

  useExternalSyncEffect(() => {
    if (
      !loopCompanions ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      setTerminalLoopFrame((currentFrame) => currentFrame + 1);
    }, TERMINAL_LOOP_DURATION_MS);

    return () => window.clearTimeout(timeout);
  }, [loopCompanions, terminalLoopFrame]);

  const activateWindow = (window: PreviewWindow) => {
    setActiveWindow(window);
    setHasManualWindowFocus(true);
  };

  const cancelSelectionClear = () => {
    if (selectionClearTimer.current !== null) {
      clearTimeout(selectionClearTimer.current);
      selectionClearTimer.current = null;
    }
  };

  // Selection frame + tag: hover or keyboard focus marks a window selected.
  // The tag anchor is measured from the window's live box relative to the
  // scene at selection time (the Teams card is content-sized and the other
  // boxes carry rem floors, so no static geometry map can mirror them). Drag
  // offsets are subtracted here and re-applied by the tag's `translate`, so
  // the tag follows the window while it is dragged. Clearing is delayed so
  // the pointer can travel to the tag below the window without the selection
  // collapsing on the way.
  const selectWindow = (target: PreviewWindow, element: HTMLElement) => {
    cancelSelectionClear();
    const scene = story.current;
    const windowElement = element.closest(".mac-window");
    if (!scene || !(windowElement instanceof HTMLElement)) {
      return;
    }
    const sceneRect = scene.getBoundingClientRect();
    const windowRect = windowElement.getBoundingClientRect();
    const dragOffset =
      target === "workspace" ? { x: 0, y: 0 } : positions[target];
    setSelection({
      window: target,
      tag: {
        left:
          windowRect.left -
          sceneRect.left +
          windowRect.width / 2 -
          dragOffset.x,
        top:
          windowRect.bottom -
          sceneRect.top +
          DISCOVER_TAG_GAP_PX -
          dragOffset.y,
      },
    });
  };

  const scheduleSelectionClear = (target: PreviewWindow) => {
    if (selectionClearTimer.current !== null) {
      clearTimeout(selectionClearTimer.current);
    }
    selectionClearTimer.current = window.setTimeout(() => {
      selectionClearTimer.current = null;
      setSelection((current) => (current?.window === target ? null : current));
    }, 200);
  };

  // Drag offsets go on the CSS `translate` property, not `transform`: the
  // side windows' reveal animations drive `transform` on the same elements
  // (with a persistent scroll-timeline fill), and `translate` composes with
  // an animated `transform` instead of being overridden by it. The whole
  // window is the drag surface; pointerdown also activates (click-to-front).
  const handleDragPointerDown = (
    dragWindow: DraggableWindow,
    event: PointerEvent<HTMLDivElement>,
  ) => {
    activateWindow(dragWindow);
    if (!window.matchMedia("(min-width: 640px)").matches) {
      return;
    }
    const scene = story.current;
    const windowElement = event.currentTarget.closest(".mac-window");
    if (!scene || !(windowElement instanceof HTMLElement)) {
      return;
    }
    // Bounds keep the whole window inside the scene box, so the scene's
    // overflow clip can never cut it off mid-drag.
    const sceneRect = scene.getBoundingClientRect();
    const windowRect = windowElement.getBoundingClientRect();
    const { x: startX, y: startY } = positions[dragWindow];
    const baseLeft = windowRect.left - startX;
    const baseTop = windowRect.top - startY;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      window: dragWindow,
      pointerId: event.pointerId,
      pointerX: event.clientX,
      pointerY: event.clientY,
      startX,
      startY,
      minX: sceneRect.left - baseLeft,
      maxX: Math.max(
        sceneRect.left - baseLeft,
        sceneRect.right - windowRect.width - baseLeft,
      ),
      minY: sceneRect.top - baseTop,
      maxY: Math.max(
        sceneRect.top - baseTop,
        sceneRect.bottom - windowRect.height - baseTop,
      ),
    };
  };

  const handleDragPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const activeDrag = drag.current;
    if (activeDrag?.pointerId !== event.pointerId) {
      return;
    }
    setPositions((current) => ({
      ...current,
      [activeDrag.window]: {
        x: clamp(
          activeDrag.startX + event.clientX - activeDrag.pointerX,
          activeDrag.minX,
          activeDrag.maxX,
        ),
        y: clamp(
          activeDrag.startY + event.clientY - activeDrag.pointerY,
          activeDrag.minY,
          activeDrag.maxY,
        ),
      },
    }));
  };

  const handleDragPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) {
      return;
    }
    event.currentTarget.releasePointerCapture(event.pointerId);
    drag.current = null;
  };

  const chatWindow = (
    target: "chatgpt" | "client",
    {
      className,
      icon,
      label,
      children,
    }: WindowChromeProps & { className: string; children: ReactNode },
  ) => (
    <div
      className={cn(
        className,
        "mac-window group bg-card absolute hidden min-w-0 overflow-hidden border p-0 text-start shadow-[0_28px_70px_-42px_rgba(15,23,42,.42)] sm:block",
        openingScene && selection?.window === target && "cli-selected",
      )}
      onPointerDown={() => activateWindow(target)}
      onPointerEnter={(event) => selectWindow(target, event.currentTarget)}
      onPointerLeave={() => scheduleSelectionClear(target)}
      style={{
        borderColor: "color-mix(in srgb, var(--foreground) 11%, transparent)",
        translate: `${positions[target].x}px ${positions[target].y}px`,
        zIndex: getWindowZIndex({
          focusedWindow,
          hasManualWindowFocus,
          window: target,
        }),
      }}
    >
      <div
        className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
        onPointerDown={(event) => handleDragPointerDown(target, event)}
        onPointerMove={handleDragPointerMove}
        onPointerUp={handleDragPointerUp}
      >
        <WindowChrome icon={icon} label={label} prominent />
      </div>
      <WindowBodyLink
        discover={discoverFor(target)}
        onBlur={() => scheduleSelectionClear(target)}
        onFocus={(event) => selectWindow(target, event.currentTarget)}
      >
        {children}
      </WindowBodyLink>
    </div>
  );

  return (
    <div
      ref={story}
      className={cn(
        // overflow-clip, not hidden: a hidden box is a scroll container and
        // would capture the companions' view() reveal timeline (see the
        // scroll-staged reveal below), leaving them permanently visible.
        "cli-story relative h-full w-full overflow-clip",
        backdrop === "wash" && "bg-background",
        backdrop === "transparent" && "cli-story-transparent",
        isAutoPlaying && "cli-story-auto",
        openingScene && "cli-story-with-scroll-reveal",
        !showCompanions && "cli-story-scene-only",
        showCompanions && !sideWindows && "cli-story-two-window",
      )}
      dir="ltr"
    >
      {includeStyles && <style>{CLI_STYLES}</style>}

      <div aria-hidden="true" className="cli-story-wash absolute inset-0" />
      <div
        aria-hidden="true"
        className="cli-story-reflection absolute inset-0"
      />

      {showCompanions &&
        sideWindows &&
        openingScene &&
        chatWindow("chatgpt", {
          className:
            "cli-chatgpt start-[2.5%] top-[8%] w-[clamp(14rem,20%,22rem)]",
          icon: <OpenAILogoIcon className="size-[1.4em]" />,
          label: "ChatGPT",
          children: <ChatGptWindow {...openingScene.chatGpt} />,
        })}
      {showCompanions &&
        sideWindows &&
        chatWindow("client", {
          className:
            "cli-client start-[2.5%] top-[8%] w-[clamp(11rem,15.5%,18.5rem)]",
          icon: <TeamsMark />,
          label: "Microsoft Teams",
          children: (
            <TeamsWindow
              compact={openingScene !== undefined}
              showAnswer={
                openingScene !== undefined ||
                !isAutoPlaying ||
                teamsLoopFrame % 2 === 1
              }
            />
          ),
        })}

      <div
        aria-label={windowLabels.workspace}
        aria-pressed={focusedWindow === "workspace"}
        className={cn(
          "cli-main-window mac-window group bg-card absolute start-[18.5%] top-[8%] h-[81%] w-[63%] overflow-hidden border p-0 text-start shadow-(--landing-stage-shadow)",
          openingScene && selection?.window === "workspace" && "cli-selected",
        )}
        onPointerDown={() => activateWindow("workspace")}
        onPointerEnter={(event) =>
          selectWindow("workspace", event.currentTarget)
        }
        onPointerLeave={() => scheduleSelectionClear("workspace")}
        style={{
          borderColor: "color-mix(in srgb, var(--foreground) 11%, transparent)",
          zIndex: getWindowZIndex({
            focusedWindow,
            hasManualWindowFocus,
            window: "workspace",
          }),
        }}
      >
        <WindowChrome label={getSceneChromeLabel(activeSceneId)} prominent />
        <WindowBodyLink
          className="bg-background relative h-[calc(100%-var(--mac-titlebar-height))] overflow-hidden"
          discover={discoverFor("workspace")}
          onBlur={() => scheduleSelectionClear("workspace")}
          onFocus={(event) => selectWindow("workspace", event.currentTarget)}
        >
          <RecordedStellaScene
            isActive={isInViewport}
            sceneId={activeSceneId}
            variant={showCompanions ? "hero" : "wide"}
          />
        </WindowBodyLink>
      </div>

      {/* Editor box: width is clamp(rem floor, scene %, rem cap) held in a
          CSS variable (cqw = scene width, the .cli-story container). The
          recording is portrait ~0.869:1 (see RecordedStellaScene), so the
          height is derived from that width: content height = width / 0.869,
          plus the titlebar. This keeps the recording aspect exact at every
          scene size instead of only at the % geometry's design width. */}
      {showCompanions && sideWindows && (
        <div
          aria-label={windowLabels.source}
          aria-pressed={focusedWindow === "source"}
          className={cn(
            "cli-response mac-window group bg-card absolute end-[2%] top-[15%] hidden h-[calc(var(--cli-editor-width)/0.869_+_var(--mac-titlebar-height))] w-[var(--cli-editor-width)] overflow-hidden border p-0 text-start shadow-[0_34px_88px_-48px_rgba(15,23,42,.5)] [--cli-editor-width:clamp(12rem,16cqw,19.5rem)] sm:block",
            openingScene && selection?.window === "source" && "cli-selected",
          )}
          key={activeScenario.id}
          onPointerDown={() => activateWindow("source")}
          onPointerEnter={(event) =>
            selectWindow("source", event.currentTarget)
          }
          onPointerLeave={() => scheduleSelectionClear("source")}
          style={{
            borderColor:
              "color-mix(in srgb, var(--foreground) 11%, transparent)",
            translate: `${positions.source.x}px ${positions.source.y}px`,
            zIndex: getWindowZIndex({
              focusedWindow,
              hasManualWindowFocus,
              window: "source",
            }),
          }}
        >
          <div
            className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
            onPointerDown={(event) => handleDragPointerDown("source", event)}
            onPointerMove={handleDragPointerMove}
            onPointerUp={handleDragPointerUp}
          >
            <WindowChrome label="Editor" />
          </div>
          <WindowBodyLink
            className="bg-background relative h-[calc(100%-var(--mac-titlebar-height))] overflow-hidden"
            discover={discoverFor("source")}
            onBlur={() => scheduleSelectionClear("source")}
            onFocus={(event) => selectWindow("source", event.currentTarget)}
          >
            <RecordedStellaScene
              crop="document"
              isActive={
                isInViewport &&
                (!openingScene || selection?.window === "source")
              }
              sceneId="editor"
              variant="portrait"
            />
          </WindowBodyLink>
        </div>
      )}

      {/* Terminal box: keeps the flex layout with a width clamp and a rem
          min-height floor sized so titlebar + command box + full results
          (steps, summary, usage) + idle prompt + status bar fit at their
          clamp() caps (~271px; the vw/font clamps all cap out by ~1700px
          viewport, so the content needs at most that). Under real height
          pressure the results block still clips first (min-h-0 +
          overflow-hidden below) instead of overlapping the idle prompt. */}
      {showCompanions && (
        <div
          aria-label={windowLabels.terminal}
          aria-live="polite"
          aria-pressed={focusedWindow === "terminal"}
          className={cn(
            "cli-window mac-window group absolute start-[5%] bottom-[4%] flex h-[76%] w-[90%] min-w-0 flex-col overflow-hidden border p-0 text-start shadow-[0_42px_100px_-38px_rgba(0,0,0,.8)] sm:start-[4.5%] sm:bottom-[14%] sm:h-[31%] sm:min-h-[17rem] sm:w-[clamp(12rem,14%,17.5rem)]",
            openingScene && selection?.window === "terminal" && "cli-selected",
          )}
          onPointerDown={() => activateWindow("terminal")}
          onPointerEnter={(event) =>
            selectWindow("terminal", event.currentTarget)
          }
          onPointerLeave={() => scheduleSelectionClear("terminal")}
          style={{
            background: "var(--terminal-chrome)",
            borderColor:
              "color-mix(in srgb, var(--terminal-foreground) 18%, transparent)",
            color: "var(--terminal-foreground)",
            translate: `${positions.terminal.x}px ${positions.terminal.y}px`,
            zIndex: getWindowZIndex({
              focusedWindow,
              hasManualWindowFocus,
              window: "terminal",
            }),
          }}
        >
          <div
            className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
            onPointerDown={(event) => handleDragPointerDown("terminal", event)}
            onPointerMove={handleDragPointerMove}
            onPointerUp={handleDragPointerUp}
          >
            <WindowChrome label="CLI" />
          </div>

          <WindowBodyLink
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
            discover={discoverFor("terminal")}
            key={`${activeScenario.id}-${terminalLoopFrame}`}
            onBlur={() => scheduleSelectionClear("terminal")}
            onFocus={(event) => selectWindow("terminal", event.currentTarget)}
            style={{
              background: "var(--terminal-background)",
              fontVariantLigatures: "none",
            }}
          >
            <div className="flex min-h-0 flex-1 flex-col p-[clamp(.25rem,.5vw,.45rem)] font-mono">
              <div
                className="flex min-h-[clamp(2.7rem,4.6vw,3.8rem)] min-w-0 items-start gap-1.5 rounded-md px-2 py-1.5 text-[.52rem] leading-relaxed sm:text-[clamp(.5rem,.66vw,.72rem)]"
                style={{ background: "var(--terminal-input)" }}
              >
                <span style={{ color: "var(--terminal-muted)" }}>&gt;</span>
                <span className="story-step story-step-visible min-w-0 flex-1">
                  <TypingCommand command={activeScenario.command} />
                </span>
              </div>

              {/* min-h-0 + overflow-hidden: under height pressure the results
                  clip instead of pushing the idle prompt into the status bar. */}
              <div className="story-step story-step-visible mt-[clamp(.2rem,.4vw,.35rem)] min-h-0 space-y-[clamp(.15rem,.32vw,.28rem)] overflow-hidden text-[.42rem] leading-[1.3] sm:text-[clamp(.4rem,.53vw,.56rem)]">
                <div
                  className="cli-result flex items-start gap-2.5"
                  style={{ animationDelay: "1.7s" }}
                >
                  <span
                    className="mt-[.45em] h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: getScenarioAccent(activeScenario) }}
                  />
                  <div className="min-w-0 flex-1">
                    <p style={{ color: "var(--terminal-muted)" }}>
                      {activeScenario.executionLabel}
                    </p>
                    <div className="mt-1 space-y-0.5 ps-1">
                      {activeScenario.steps.map((step, index) => (
                        <p
                          className="flex min-w-0 gap-2"
                          key={step.label}
                          style={{ color: "var(--terminal-muted)" }}
                        >
                          <span aria-hidden="true">
                            {index === activeScenario.steps.length - 1
                              ? "└"
                              : "├"}
                          </span>
                          <TruncatedText>{step.label}</TruncatedText>
                          <span className="ms-auto shrink-0 tabular-nums">
                            {step.meta}
                          </span>
                        </p>
                      ))}
                    </div>
                  </div>
                </div>

                <div
                  className="cli-result cli-summary items-start gap-2"
                  style={{ animationDelay: "2.4s" }}
                >
                  <span
                    className="mt-[.4em] h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: getScenarioAccent(activeScenario) }}
                  />
                  <p style={{ color: "var(--terminal-muted)" }}>
                    <span style={{ color: "var(--terminal-foreground)" }}>
                      {activeScenario.result}
                    </span>{" "}
                    {activeScenario.detail}
                  </p>
                </div>

                <p
                  className="cli-result ps-4"
                  style={{
                    animationDelay: "2.8s",
                    color: "var(--terminal-muted)",
                  }}
                >
                  · {activeScenario.usage}
                </p>
              </div>

              <div
                aria-hidden="true"
                className="cli-idle-prompt mt-auto hidden min-h-[clamp(1.6rem,2.4vw,2rem)] shrink-0 items-center rounded-md border px-2 text-[.46rem] sm:flex sm:text-[clamp(.4rem,.56vw,.56rem)]"
                style={{
                  borderColor:
                    "color-mix(in srgb, var(--terminal-foreground) 14%, transparent)",
                  color: "var(--terminal-muted)",
                }}
              >
                <span>&gt;</span>
                <span
                  className="cli-cursor ms-2 h-[1.05em] w-[.08em]"
                  style={{ background: "var(--terminal-foreground)" }}
                />
              </div>
            </div>

            <div
              className="flex min-h-[clamp(1.45rem,2.2vw,1.9rem)] shrink-0 items-center border-t px-[clamp(.4rem,.7vw,.6rem)] font-mono text-[.4rem] sm:text-[clamp(.38rem,.52vw,.54rem)]"
              style={{
                borderColor:
                  "color-mix(in srgb, var(--terminal-foreground) 12%, transparent)",
                color: "var(--terminal-muted)",
              }}
            >
              <SessionStatus scenario={activeScenario} />
            </div>
          </WindowBodyLink>
        </div>
      )}

      {openingScene && selection && (
        <DiscoverTag
          dragOffset={
            selection.window === "workspace"
              ? undefined
              : positions[selection.window]
          }
          slug={slugForWindow(selection.window)}
          href={openingScene.productHrefs[slugForWindow(selection.window)]}
          label={openingScene.productLabels[slugForWindow(selection.window)]}
          onPointerEnter={cancelSelectionClear}
          onPointerLeave={() => scheduleSelectionClear(selection.window)}
          position={selection.tag}
        />
      )}
    </div>
  );
};

type ChatGptWindowProps = {
  prompt: string;
  document: string;
  clause: string;
  notice: string;
};

const ChatGptWindow = ({
  prompt,
  document,
  clause,
  notice,
}: ChatGptWindowProps) => (
  <div
    className="text-foreground space-y-[1em] p-[1.2em] text-[clamp(.625rem,.84cqw,.9rem)] leading-snug"
    dir="auto"
  >
    <p className="bg-muted ms-auto w-fit max-w-[88%] rounded-[1.3em] px-[1em] py-[.65em]">
      {prompt}
    </p>
    <div
      className="text-3xs xl:text-2xs flex items-center gap-1 2xl:text-xs"
      dir="ltr"
    >
      <StellaMark className="size-[1.3em] shrink-0" />
      <span className="font-semibold">stella</span>
      <span className="text-muted-foreground">MCP</span>
      <span className="text-muted-foreground text-3xs 2xl:text-2xs font-mono">
        {CLI_DEMO_TOOLS.searchAcrossMatters}
      </span>
    </div>
    <div
      data-cli-reply
      className="border-border flex items-center gap-[.65em] rounded-lg border p-[.7em]"
    >
      <DocumentMark kind="word" className="size-[1.7em] shrink-0" />
      <p className="min-w-0 font-medium">
        {document}
        <br />
        <bdi className="text-muted-foreground text-3xs xl:text-2xs 2xl:text-xs">
          {clause}
        </bdi>
      </p>
      <span className="ms-auto shrink-0 font-semibold">{notice}</span>
    </div>
  </div>
);

// The Teams chrome lives in the parent (wrapped in the drag handle); this is
// only the window body.
const TeamsWindow = ({
  showAnswer,
  compact,
}: {
  showAnswer: boolean;
  compact: boolean;
}) => (
  <>
    {!compact && (
      <div
        className="border-b px-[clamp(.5rem,.9cqw,.8rem)] py-[clamp(.25rem,.5cqw,.45rem)]"
        style={{
          borderColor: "color-mix(in srgb, var(--foreground) 8%, transparent)",
        }}
      >
        <TruncatedText
          className="text-foreground text-[clamp(.5rem,.85cqw,.8rem)] font-semibold"
          render={<p />}
        >
          {storyTeamsExchange.channel}
        </TruncatedText>
        <TruncatedText
          className="text-muted-foreground text-[clamp(.42rem,.68cqw,.62rem)]"
          render={<p />}
        >
          {storyTeamsExchange.context}
        </TruncatedText>
      </div>
    )}
    <div className="space-y-[clamp(.42rem,.8cqw,.7rem)] p-[clamp(.5rem,.9cqw,.8rem)] text-[clamp(.45rem,.7cqw,.66rem)] leading-snug">
      <div className="story-step story-step-visible flex gap-2">
        <span className="bg-muted text-foreground flex h-[clamp(1.25rem,2.3cqw,1.9rem)] w-[clamp(1.25rem,2.3cqw,1.9rem)] shrink-0 items-center justify-center rounded-full font-semibold">
          P
        </span>
        <div className="min-w-0">
          <p className="text-foreground font-semibold">
            {storyTeamsExchange.role}
          </p>
          <TruncatedText
            className="text-muted-foreground"
            lines={2}
            render={<p />}
          >
            {storyTeamsExchange.prompt}
          </TruncatedText>
        </div>
      </div>
      <div
        data-cli-reply
        className={cn(
          "story-step flex gap-2",
          showAnswer && "story-step-visible",
        )}
      >
        <span
          className="flex h-[clamp(1.25rem,2.3cqw,1.9rem)] w-[clamp(1.25rem,2.3cqw,1.9rem)] shrink-0 items-center justify-center rounded-md"
          style={{ background: AGENT_ACCENT, color: AGENT_ACCENT_FOREGROUND }}
        >
          <StellaMark className="h-[62%] w-[62%]" />
        </span>
        <div className="min-w-0">
          <p className="text-foreground font-semibold">
            stella agent
            <span className="bg-muted text-muted-foreground ms-1 rounded px-1 text-[.78em] font-medium">
              APP
            </span>
          </p>
          {/* One beat per card: the answer line carries the deviations; the
              detail lives in the review scene the story flows into. */}
          <TruncatedText
            className="text-muted-foreground"
            lines={2}
            render={<p />}
          >
            {storyTeamsExchange.response}
          </TruncatedText>
        </div>
      </div>
    </div>
  </>
);

const TeamsMark = () => (
  <svg
    aria-hidden="true"
    className="h-[clamp(.65rem,1vw,.85rem)] w-[clamp(.65rem,1vw,.85rem)] shrink-0"
    viewBox="0 0 20 20"
  >
    <rect fill="#6264a7" height="14" rx="3" width="14" x="1" y="4" />
    <circle cx="15.5" cy="5" fill="#7b83eb" r="2.5" />
    <path d="M5 7h7v2H9.7v6H7.3V9H5z" fill="white" />
    <path
      d="M15 8h2.5A1.5 1.5 0 0 1 19 9.5v5A1.5 1.5 0 0 1 17.5 16H15z"
      fill="#7b83eb"
    />
  </svg>
);

const TypingCommand = ({ command }: { command: string }) => {
  let characterIndex = 0;
  return (
    <span
      aria-label={command}
      className="cli-command min-w-0 flex-1 font-semibold whitespace-pre-wrap"
    >
      {[...command.matchAll(/\s+|\S+/gu)].map((tokenMatch) => {
        const token = tokenMatch[0];
        const tokenStart = tokenMatch.index;
        if (/^\s+$/u.test(token)) {
          return (
            <span aria-hidden="true" key={`space-${tokenStart}`}>
              {token}
            </span>
          );
        }
        return (
          <span
            aria-hidden="true"
            className="inline-block whitespace-nowrap"
            key={`token-${tokenStart}`}
          >
            {[...token.matchAll(/[\s\S]/gu)].map((characterMatch) => {
              const character = characterMatch[0];
              const delay =
                COMMAND_TYPE_DELAY_MS +
                characterIndex * COMMAND_CHARACTER_DELAY_MS;
              characterIndex += 1;
              const characterStart = tokenStart + characterMatch.index;
              return (
                <span
                  className="cli-command-character"
                  key={`character-${characterStart}`}
                  style={{ animationDelay: `${delay}ms` }}
                >
                  {character}
                </span>
              );
            })}
          </span>
        );
      })}
    </span>
  );
};

const WindowChrome = ({
  icon,
  label,
  prominent = false,
}: WindowChromeProps) => (
  <div className="mac-titlebar relative flex shrink-0 items-center">
    <MacTrafficLights />
    <div
      className={cn(
        "text-muted-foreground pointer-events-none absolute inset-0 flex min-w-0 items-center justify-center gap-[clamp(.2rem,.35vw,.32rem)] px-[28%] text-[clamp(.38rem,.62vw,.62rem)]",
        prominent && "text-foreground font-medium",
      )}
    >
      {icon}
      <TruncatedText>{label}</TruncatedText>
    </div>
  </div>
);

export const MacTrafficLights = () => (
  <div
    aria-hidden="true"
    data-traffic-lights
    className="relative z-1 flex items-center gap-[clamp(.28rem,.48vw,.48rem)]"
  >
    <span className="mac-traffic-light bg-[var(--mac-close)]">
      <svg className="mac-traffic-glyph" viewBox="0 0 12 12">
        <path
          d="M3 3l6 6M9 3L3 9"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </span>
    <span className="mac-traffic-light bg-[var(--mac-minimize)]">
      <svg className="mac-traffic-glyph" viewBox="0 0 12 12">
        <path
          d="M2 6h8"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    </span>
    <span className="mac-traffic-light bg-[var(--mac-maximize)]">
      <svg className="mac-traffic-glyph" viewBox="0 0 12 12">
        <path d="M2 2h7L2 9zM10 10H3l7-7z" fill="currentColor" />
      </svg>
    </span>
  </div>
);

type WindowChromeProps = {
  icon?: ReactNode;
  label: string;
  prominent?: boolean;
};

type CliMcpPreviewProps = {
  /**
   * "wash": opaque scene background (standalone embeds).
   * "transparent": only the radial blooms; the surface behind the scene
   * (e.g. the homepage hero gradient) shows through.
   */
  backdrop?: "wash" | "transparent";
  /**
   * The homepage stages its chat windows on scroll. In this scene, each window shows a hover/focus chip linking to
   * its product page (the main window follows the active scene). Omitted in
   * embeds that have their own product links. The label, the product names,
   * and the product URLs arrive together because this island has neither a
   * translator nor a locale; pairing them in one prop means a caller cannot
   * supply a translated verb and leave the product name English, or send a
   * reader on /cs/ to the English page.
   */
  openingScene?: {
    chatGpt: ChatGptWindowProps;
    productLabels: Record<ProductSlug, string>;
    productHrefs: Record<ProductSlug, string>;
  };
  includeStyles?: boolean;
  initialScenarioId?: CliScenarioId;
  sceneId?: ProductStorySceneId;
  showCompanions?: boolean;
  /**
   * Accessible names for the window drag handles, from
   * `resolveSceneWindowLabels`. Required, not optional with an English
   * fallback: the handles render in every mount, so a default would be an
   * English `aria-label` waiting for the next localized scene.
   */
  windowLabels: Record<SceneWindowId, string>;
  /**
   * The chat and Editor side companions. Set false to slim to just the CLI
   * terminal + the main stella window — a clean "CLI → stella" two-window
   * scene for the cli-mcp page.
   */
  sideWindows?: boolean;
};

type CliScenarioId = "search" | "template" | "case-law";

const PREVIEW_WINDOW_Z_INDEX = {
  chatgpt: 5,
  client: 1,
  workspace: 3,
  source: 2,
  terminal: 4,
} as const;

type PreviewWindow = keyof typeof PREVIEW_WINDOW_Z_INDEX;

const STORY_PHASES = openingProductStory;

// The floating companion windows; the main workspace window is the scene
// backdrop and stays fixed.
type DraggableWindow = Exclude<PreviewWindow, "workspace">;

type WindowSelection = {
  window: PreviewWindow;
  // Tag anchor measured relative to the scene at selection time; see
  // selectWindow.
  tag: { left: number; top: number };
};

type DragState = {
  window: DraggableWindow;
  pointerId: number;
  pointerX: number;
  pointerY: number;
  startX: number;
  startY: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
};

type CliScenario = {
  id: CliScenarioId;
  type: "agent" | "cli";
  command: string;
  result: string;
  detail: string;
  executionLabel: string;
  usage: string;
  steps: readonly { label: string; meta: string }[];
};

// Every transcript shows real CLI surface: the commands mirror the MCP
// tool registry the CLI is generated from. Do not script capabilities the
// CLI does not have (there is no natural-language "ask" command).
const SCENARIOS: readonly [CliScenario, ...CliScenario[]] = [
  {
    id: "search",
    type: "cli",
    command: 'stella search matters "change of control"',
    result: "Found 9 passages",
    detail: "across 18 documents",
    executionLabel: "Ran 1 CLI command",
    usage: "Completed in 0.8s · 9 results",
    steps: [
      { label: CLI_DEMO_TOOLS.searchAcrossMatters, meta: "18 documents" },
      { label: "Matched passages", meta: "9 hits" },
      { label: "Printed results", meta: "text · json" },
    ],
  },
  {
    id: "template",
    type: "cli",
    command: "stella template fill supply-agreement",
    result: "Drafted Supply_Agreement.docx",
    detail: "with 12 resolved fields",
    executionLabel: "Ran 1 CLI command",
    usage: "Completed in 2.1s · 12 fields",
    steps: [
      { label: CLI_DEMO_TOOLS.fillTemplate, meta: "2026/031" },
      { label: "Resolved matter fields", meta: "12 values" },
      { label: "Saved draft to matter", meta: "complete" },
    ],
  },
  {
    id: "case-law",
    type: "cli",
    command: 'stella case-law search "MAC clause" --country SK',
    result: "Found 12 decisions",
    detail: "from official sources",
    executionLabel: "Ran 1 CLI command",
    usage: "Completed in 0.7s · 12 results",
    steps: [
      { label: "Queried connected court sources", meta: "0.7s" },
      { label: "Ranked matching decisions", meta: "12 results" },
      { label: "Opened the leading decision", meta: "verified" },
    ],
  },
] as const;

const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value));

const AGENT_ACCENT = "#d97757";
// White in both themes: the accent chip is a fixed brand color (like the
// Teams mark above), so its glyph must not follow the theme's foreground.
const AGENT_ACCENT_FOREGROUND = "#fff";
const ACTIVE_WINDOW_Z_INDEX = 20;
const PINNED_MAIN_Z_INDEX = 0;
const COMMAND_TYPE_DELAY_MS = 350;
const COMMAND_CHARACTER_DELAY_MS = 24;
const TERMINAL_LOOP_DURATION_MS = 9000;

const getInitialActiveWindow = (): PreviewWindow => "terminal";

// Product destination per scene for the main window's discover chip; the
// companion windows have fixed products. Slugs only: both the URL and the
// product name come from the `openingScene` prop (localized by the mounting Astro
// page), so the scene cannot drift from the nav menus, hold an English name on
// a localized page, or link out of the reader's locale.
const DISCOVER_SCENE_SLUGS = {
  workspace: "workspace",
  review: "tabular-review",
  "review-citation": "tabular-review",
  editor: "editor",
  agent: "agent",
  cli: "cli-mcp",
  templates: "templates",
  "template-fill": "templates",
} as const satisfies Record<ProductStorySceneId, ProductSlug>;

// Gap between a selected window's bottom edge and its tag; the tag anchor
// itself is measured from the window's live box in selectWindow, because the
// windows clip their children (overflow-hidden) and the tag must render as a
// scene-level sibling.
const DISCOVER_TAG_GAP_PX = 9;

// Companion windows map to fixed products; the main window's product
// follows the active scene via DISCOVER_SCENE_SLUGS.
const DISCOVER_WINDOW_SLUGS = {
  chatgpt: "cli-mcp",
  client: "agent",
  source: "editor",
  terminal: "cli-mcp",
} as const satisfies Record<DraggableWindow, ProductSlug>;

// Astro dev preloads client-only islands in an iframe. The editor demo
// uses one, and the landing page disallows framing.
function editorDevReload(slug: ProductSlug) {
  const { DEV } = import.meta.env;
  return DEV && slug === "editor" ? "" : undefined;
}

type WindowBodyLinkProps = {
  children: ReactNode;
  className?: string;
  discover?: { slug: ProductSlug; href: string; label: string } | undefined;
  onBlur: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  style?: CSSProperties;
};

// Window body: a real link to the product page in the interactive hero
// (where `discover` is provided); a plain container in embeds. The window
// chrome above it is the drag handle.
const WindowBodyLink = ({
  children,
  className,
  discover,
  onBlur,
  onFocus,
  style,
}: WindowBodyLinkProps) => {
  if (!discover) {
    return (
      <div className={className} style={style}>
        {children}
      </div>
    );
  }
  return (
    <a
      aria-label={discover.label}
      className={cn(
        "block cursor-pointer text-inherit no-underline",
        className,
      )}
      data-astro-reload={editorDevReload(discover.slug)}
      href={discover.href}
      onBlur={onBlur}
      onFocus={onFocus}
      style={style}
    >
      {children}
    </a>
  );
};

type DiscoverTagProps = {
  slug: ProductSlug;
  dragOffset?: { x: number; y: number } | undefined;
  href: string;
  label: string;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  // Measured anchor: the horizontal centre of the window's bottom edge,
  // relative to the scene, without the drag offset (re-applied via
  // `translate`). Physical left/top is safe: the scene root is dir="ltr".
  position: { left: number; top: number };
};

// Selection tag: rendered below the selected window in the style of a
// design-tool selection frame. The tag is the only link surface; the frame
// itself is the `cli-selected` outline on the window.
const DiscoverTag = ({
  slug,
  dragOffset,
  href,
  label,
  onPointerEnter,
  onPointerLeave,
  position,
}: DiscoverTagProps) => (
  <a
    onPointerEnter={onPointerEnter}
    onPointerLeave={onPointerLeave}
    className="cli-discover-tag absolute z-[70] inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold whitespace-nowrap no-underline shadow-md"
    dir="auto"
    data-astro-reload={editorDevReload(slug)}
    href={href}
    style={{
      left: position.left,
      top: position.top,
      background: "var(--primary)",
      color: "var(--primary-foreground)",
      translate: dragOffset ? `${dragOffset.x}px ${dragOffset.y}px` : undefined,
      transform: "translateX(-50%)",
    }}
  >
    {label}
    <span aria-hidden="true" className="rtl:inline-block rtl:-scale-x-100">
      →
    </span>
  </a>
);

type WindowZIndexOptions = {
  focusedWindow: PreviewWindow;
  hasManualWindowFocus: boolean;
  window: PreviewWindow;
};

// The main workspace window is the scene's backdrop: the floating companions
// stack above it, and the auto-playing choreography never raises it. Only an
// explicit user click/focus brings it forward; clicking any companion sends
// it back behind them.
const getWindowZIndex = ({
  focusedWindow,
  hasManualWindowFocus,
  window,
}: WindowZIndexOptions) => {
  if (window === "workspace") {
    return hasManualWindowFocus && focusedWindow === "workspace"
      ? ACTIVE_WINDOW_Z_INDEX
      : PINNED_MAIN_Z_INDEX;
  }
  return focusedWindow === window
    ? ACTIVE_WINDOW_Z_INDEX
    : PREVIEW_WINDOW_Z_INDEX[window];
};

const getScenarioAccent = (scenario: CliScenario) =>
  scenario.type === "agent" ? AGENT_ACCENT : "var(--terminal-accent)";

const getSceneChromeLabel = (sceneId: ProductStorySceneId) => {
  if (sceneId === "workspace") {
    return "Project Atlas · Files";
  }
  if (sceneId === "review") {
    return "Project Atlas · Table";
  }
  if (sceneId === "review-citation") {
    return "Project Atlas · Table";
  }
  if (sceneId === "editor") {
    return "Meridian supply · Editor";
  }
  if (sceneId === "agent") {
    return "Project Atlas · Agent";
  }
  if (sceneId === "templates") {
    return "Supply Agreement · Templates";
  }
  if (sceneId === "template-fill") {
    return "Supply Agreement · Fill";
  }
  return "Agent";
};

const toPreviewWindow = (window: ProductStoryWindowId): PreviewWindow => {
  if (window === "teams") {
    return "client";
  }
  if (window === "app") {
    return "workspace";
  }
  if (window === "editor") {
    return "source";
  }
  return "terminal";
};

type FocusedWindowOptions = {
  activeWindow: PreviewWindow;
  focus: ProductStoryWindowId;
  hasManualWindowFocus: boolean;
  isAutoPlaying: boolean;
  showCompanions: boolean;
};

const getFocusedWindow = ({
  activeWindow,
  focus,
  hasManualWindowFocus,
  isAutoPlaying,
  showCompanions,
}: FocusedWindowOptions): PreviewWindow => {
  if (!showCompanions) {
    return "workspace";
  }
  if (hasManualWindowFocus) {
    return activeWindow;
  }
  if (isAutoPlaying) {
    return toPreviewWindow(focus);
  }
  return activeWindow;
};

const SessionStatus = ({ scenario }: { scenario: CliScenario }) => {
  if (scenario.type === "cli") {
    return (
      <span className="flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap">
        <span className="text-success font-semibold">▶ CLI</span>
        <span>authenticated</span>
        <span>·</span>
        <span>read-only</span>
      </span>
    );
  }

  return (
    <span className="flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap">
      <span className="font-semibold" style={{ color: AGENT_ACCENT }}>
        ▶▶ agent
      </span>
      <span>·</span>
      <span>MCP</span>
    </span>
  );
};

const CLI_STYLES = `
  .cli-story {
    --mac-close: #ff5f57;
    --mac-maximize: #28c840;
    --mac-minimize: #febc2e;
    --mac-titlebar-height: clamp(1.7rem, 2.35vw, 2.15rem);
    --teams-accent: #6264a7;
    container-type: inline-size;
    isolation: isolate;
  }
  .mac-window {
    border-radius: clamp(.62rem, 1vw, .9rem);
    /* --card is translucent in the dark theme; windows overlap, so composite
       it over the page background for an opaque surface. */
    background: linear-gradient(var(--card), var(--card)) var(--background);
  }
  /* Design-tool style selection frame; paired with the DiscoverTag rendered
     under the selected window. */
  .cli-selected {
    outline: 2px solid var(--primary);
    outline-offset: 5px;
  }
  .mac-window::after {
    content: "";
    position: absolute;
    z-index: 50;
    inset: 0;
    pointer-events: none;
    border-radius: inherit;
    background: var(--background);
    opacity: .1;
    transition: opacity 320ms var(--ease-out);
  }
  .cli-window::after { background: var(--terminal-background); }
  .mac-window[aria-pressed="true"]::after { opacity: 0; }
  .story-step {
    opacity: 0;
    transform: translate3d(0, 5px, 0);
    transition:
      opacity 360ms var(--ease-out),
      transform 360ms var(--ease-out);
  }
  .story-step-visible {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
  .mac-titlebar {
    height: var(--mac-titlebar-height);
    padding-inline: clamp(.52rem, .78vw, .7rem);
    border-bottom: 1px solid color-mix(in srgb, var(--foreground) 8%, transparent);
    background:
      linear-gradient(
        180deg,
        color-mix(in srgb, var(--card) 98%, white 2%),
        color-mix(in srgb, var(--card) 94%, var(--muted) 6%)
      );
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 50%, transparent);
  }
  .dark .mac-titlebar {
    background:
      linear-gradient(
        180deg,
        color-mix(in srgb, var(--card) 96%, white 4%),
        color-mix(in srgb, var(--card) 92%, black 8%)
      );
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 9%, transparent);
  }
  .mac-traffic-light {
    display: flex;
    align-items: center;
    justify-content: center;
    width: clamp(.4rem, .52vw, .58rem);
    height: clamp(.4rem, .52vw, .58rem);
    flex: none;
    border-radius: 9999px;
    box-shadow:
      inset 0 0 0 1px color-mix(in srgb, black 9%, transparent),
      0 1px 1px color-mix(in srgb, black 12%, transparent);
  }
  .mac-traffic-glyph {
    color: color-mix(in srgb, black 58%, transparent);
    width: 82%;
    height: 82%;
    opacity: 0;
  }
  [data-traffic-lights]:hover .mac-traffic-glyph { opacity: 1; }
  .cli-window .mac-titlebar {
    color: var(--terminal-muted);
    border-bottom-color:
      color-mix(in srgb, var(--terminal-foreground) 11%, transparent);
    background:
      linear-gradient(
        180deg,
        color-mix(in srgb, var(--terminal-chrome) 96%, white 4%),
        var(--terminal-chrome)
      );
    box-shadow: inset 0 1px 0 color-mix(in srgb, white 8%, transparent);
  }
  .cli-story-wash {
    background:
      radial-gradient(ellipse 58% 66% at 18% 76%, color-mix(in srgb, #9ecfff 28%, transparent), transparent 72%),
      radial-gradient(ellipse 52% 58% at 84% 30%, color-mix(in srgb, #c4dcff 24%, transparent), transparent 74%),
      linear-gradient(180deg, color-mix(in srgb, var(--background) 96%, #dceeff 4%), color-mix(in srgb, var(--background) 84%, #b9d9ff 16%));
  }
  .dark .cli-story-wash {
    background:
      radial-gradient(ellipse 58% 66% at 18% 76%, color-mix(in srgb, #24527a 22%, transparent), transparent 72%),
      radial-gradient(ellipse 52% 58% at 84% 30%, color-mix(in srgb, #1f3f61 18%, transparent), transparent 74%),
      linear-gradient(180deg, color-mix(in srgb, var(--background) 96%, #142233 4%), color-mix(in srgb, var(--background) 84%, #172a40 16%));
  }
  /* Transparent backdrop: the shared hero gradient behind the scene is the
     only surface; painting anything here reads as a boxed preview background. */
  .cli-story-transparent .cli-story-wash,
  .dark .cli-story-transparent .cli-story-wash {
    background: none;
  }
  .cli-story-transparent .cli-story-reflection {
    display: none;
  }
  .cli-story-reflection {
    opacity: .44;
    background: linear-gradient(112deg, transparent 12%, color-mix(in srgb, white 44%, transparent) 38%, transparent 57%);
    transform: translate3d(-18%, 0, 0);
    filter: blur(42px);
  }
  .dark .cli-story-reflection { opacity: .1; }
  .cli-summary { display: none; }
  @container (min-width: 70rem) {
    .cli-summary { display: flex; }
  }
  @keyframes cli-window-enter {
    from { opacity: 0; transform: translate3d(0, 18px, 0) scale(.985); }
    to { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
  }
  @keyframes cli-character-enter {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes cli-result-enter {
    from { opacity: 0; transform: translate3d(0, 5px, 0); }
    to { opacity: 1; transform: translate3d(0, 0, 0); }
  }
  @keyframes cli-cursor {
    0%, 45% { opacity: 1; }
    46%, 100% { opacity: 0; }
  }
  /* Companions arrive from OUTSIDE the scene (never from behind the main
     window) and stay fully invisible through the first half of the motion,
     so a scrubbed mid-state never ghosts over the main window. */
  @keyframes cli-side-start-reveal {
    from { opacity: 0; filter: blur(4px); transform: translate3d(-55%, 16px, 0) scale(.97); }
    55% { opacity: 0; filter: blur(4px); }
    to { opacity: 1; filter: blur(0); transform: translate3d(0, 0, 0) scale(1); }
  }
  @keyframes cli-side-end-reveal {
    from { opacity: 0; filter: blur(4px); transform: translate3d(55%, 20px, 0) scale(.97); }
    55% { opacity: 0; filter: blur(4px); }
    to { opacity: 1; filter: blur(0); transform: translate3d(0, 0, 0) scale(1); }
  }
  /* Leave room for the terminal's 17rem content floor below ChatGPT. */
  @media (width < 75rem) {
    .cli-story-with-scroll-reveal .cli-window { display: none; }
  }
  @media (640px <= width < 58rem) {
    .cli-story-with-scroll-reveal :is(.cli-chatgpt, .cli-client, .cli-response) { display: none; }
    .cli-story-with-scroll-reveal .cli-main-window {
      inset-inline-start: 10%;
      width: 80%;
      height: 90%;
      top: 5%;
    }
  }
  @media (min-width: 58rem) {
    .cli-story-with-scroll-reveal .cli-main-window {
      inset-inline-start: 16%;
      top: 7%;
      width: 68%;
      height: 86%;
      box-shadow: 0 18px 48px -20px var(--preview-window-shadow), 0 2px 6px rgb(0 0 0 / 5%);
    }
    .cli-story-with-scroll-reveal .cli-client {
      inset: auto 3.5% 12% auto;
      width: clamp(11.5rem, 16%, 18rem);
    }
    .cli-story-with-scroll-reveal .cli-response {
      --cli-editor-width: max(12rem, 17cqw);
      top: 9%;
    }
    .cli-story-with-scroll-reveal .cli-window {
      width: 19%;
      bottom: 13%;
      height: 37%;
      box-shadow: 0 18px 40px -16px rgb(0 0 0 / 35%), 0 3px 8px rgb(0 0 0 / 10%);
    }
  }
  .cli-story-with-scroll-reveal .mac-window::after {
    opacity: 0;
  }
  .cli-window { animation: cli-window-enter 800ms var(--ease-out) 120ms backwards; }
  .cli-chatgpt, .cli-client { animation: cli-side-start-reveal 760ms var(--ease-out) 280ms backwards; }
  .cli-command-character {
    opacity: 0;
    animation: cli-character-enter 1ms steps(1, start) forwards;
  }
  .cli-result { animation: cli-result-enter 420ms var(--ease-out) both; }
  .cli-response { animation: cli-side-end-reveal 820ms var(--ease-out) 460ms backwards; }
  .cli-cursor { animation: cli-cursor 900ms steps(1, end) infinite; }
  /* Show the finished command at rest. Selecting the terminal starts one take. */
  .cli-story-with-scroll-reveal .cli-window:not(.cli-selected) :is(.cli-command-character, .cli-result, .cli-cursor) {
    animation: none;
    opacity: 1;
  }
  @supports (animation-timeline: scroll()) {
    /* Root distance keeps the opening frame independent of viewport height.
       Animate transform so dragging via translate remains independent. */
    @keyframes cli-main-scroll-settle {
      from { transform: translateY(-5%) scale(1.12); }
      to { transform: none; }
    }
    @keyframes cli-companion-reveal {
      from { opacity: 0; pointer-events: none; transform: translate3d(var(--entry-x), 14px, 0) scale(.98); }
      to { opacity: 1; transform: none; }
    }
    @media (min-width: 640px) and (prefers-reduced-motion: no-preference) {
      .cli-story-with-scroll-reveal .cli-main-window {
        transform-origin: 50% 0%;
        animation: cli-main-scroll-settle cubic-bezier(.22, .61, .36, 1) both;
        animation-duration: auto;
        animation-timeline: scroll(root);
        animation-range: 0px 420px;
      }
      .cli-story-with-scroll-reveal .cli-chatgpt {
        --entry-x: -12%;
        animation-range: 100px 320px;
      }
      .cli-story-with-scroll-reveal .cli-response {
        --entry-x: 12%;
        animation-range: 150px 390px;
      }
      .cli-story-with-scroll-reveal .cli-client {
        --entry-x: 10%;
        animation-range: 190px 450px;
      }
      .cli-story-with-scroll-reveal .cli-window {
        --entry-x: -5%;
        animation-range: 190px 450px;
      }
      .cli-story-with-scroll-reveal :is(.cli-chatgpt, .cli-client, .cli-response, .cli-window) {
        animation-name: cli-companion-reveal;
        animation-duration: auto;
        animation-delay: 0s;
        animation-timing-function: cubic-bezier(.25, .65, .35, 1);
        animation-fill-mode: both;
        animation-timeline: scroll(root);
      }
    }
  }
  .cli-story-scene-only .cli-client,
  .cli-story-scene-only .cli-response,
  .cli-story-scene-only .cli-window {
    display: none;
  }
  .cli-story-scene-only .cli-main-window {
    inset: 3% auto auto 3%;
    width: 94%;
    height: 94%;
  }
  /* Frameless embeds: only the main window renders, nothing can stray, so
     the scene may let the window's shadow breathe instead of clipping it at
     the container edge. (The hero keeps its clip for drag bounds.) */
  .cli-story.cli-story-scene-only {
    overflow: visible;
  }
  /* Two-window mode (sideWindows=false): with the Teams and Editor companions
     gone, widen and recentre the main window into the space they vacated and
     enlarge the terminal a touch, so the CLI -> stella scene reads as an
     intentional pair rather than a 63% window with empty flanks. Desktop only;
     the mobile layout below already stacks main + terminal. */
  @media (min-width: 640px) {
    .cli-story-two-window .cli-main-window {
      inset-inline-start: 15%;
      top: 7%;
      width: 71%;
      height: 83%;
    }
    .cli-story-two-window .cli-window {
      inset-inline-start: 6%;
      bottom: 11%;
      height: 34%;
      width: clamp(13rem, 17%, 20rem);
    }
  }
  @media (max-width: 639px) {
    .cli-main-window {
      inset: 4% auto auto 3%;
      width: 94%;
      height: 60%;
    }
    /* The 60% height above makes room for the terminal card in the hero's
       mobile layout; frameless scene-only embeds have no companions, so the
       main window keeps filling its box. */
    .cli-story-scene-only .cli-main-window {
      inset: 3% auto auto 3%;
      height: 94%;
    }
    .cli-window {
      inset: auto auto 2.5% 5%;
      width: 90%;
      height: 33%;
    }
    /* Two-window product scenes stack vertically on mobile. Give the
       terminal enough room for its titlebar, command, results, and status
       while keeping the app window as the larger surface. */
    .cli-story-two-window .cli-main-window {
      height: 55%;
    }
    .cli-story-two-window .cli-window {
      height: 39%;
    }
    .cli-story-with-scroll-reveal .cli-selected {
      outline: none;
    }
    .cli-story-with-scroll-reveal .cli-discover-tag {
      display: none;
    }
    .cli-story-with-scroll-reveal .cli-main-window {
      --cli-main-width: 94cqw;
      inset-block: 50% auto;
      inset-inline: 50% auto;
      width: var(--cli-main-width);
      height: calc(var(--cli-main-width) / 1.674 + var(--mac-titlebar-height));
      animation: none;
      transform: none;
      translate: -50% -50%;
    }
    .cli-idle-prompt { display: none; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cli-window,
    .cli-command-character,
    .cli-result,
    .cli-response,
    .cli-client,
    .cli-chatgpt,
    .cli-main-window,
    .cli-cursor { animation: none; }
    .cli-command-character { opacity: 1; }
    .mac-window::after { display: none; }
    .story-step {
      opacity: 1;
      transform: none;
      transition: none;
    }
  }
`;
