import { useDeferredValue, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";

import { PreviewCanvas } from "./components/PreviewCanvas";
import { useMhtEditor } from "./hooks/useMhtEditor";
import { UI_PREFS_KEY } from "./lib/mht/storage";
import styles from "./App.module.css";

interface ToolBallPosition {
  x: number;
  y: number;
}

const TOOL_BALL_STORAGE_KEY = `${UI_PREFS_KEY}:tool-ball-position`;
const TOOL_BALL_DEFAULT_POSITION: ToolBallPosition = { x: 0.08, y: 0.58 };
const TOOL_BALL_DRAG_THRESHOLD = 6;
const MOBILE_BREAKPOINT = 920;

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

function readToolBallPosition(): ToolBallPosition {
  if (typeof window === "undefined") {
    return TOOL_BALL_DEFAULT_POSITION;
  }

  try {
    const raw = window.localStorage.getItem(TOOL_BALL_STORAGE_KEY);
    if (!raw) {
      return TOOL_BALL_DEFAULT_POSITION;
    }

    const parsed = JSON.parse(raw) as Partial<ToolBallPosition>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") {
      return TOOL_BALL_DEFAULT_POSITION;
    }

    return {
      x: clamp(parsed.x, 0.04, 0.96),
      y: clamp(parsed.y, 0.08, 0.92),
    };
  } catch {
    return TOOL_BALL_DEFAULT_POSITION;
  }
}

function writeToolBallPosition(position: ToolBallPosition) {
  try {
    window.localStorage.setItem(TOOL_BALL_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // ignore localStorage write failures
  }
}

function getToolBallMetrics(viewportWidth: number) {
  if (viewportWidth <= MOBILE_BREAKPOINT) {
    return { size: 30, edgeGap: 4 };
  }

  return { size: 34, edgeGap: 8 };
}

function App() {
  const editor = useMhtEditor();
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const [partUrls, setPartUrls] = useState<Record<string, string>>({});
  const [viewport, setViewport] = useState(() => ({
    width: typeof window === "undefined" ? 1280 : window.innerWidth,
    height: typeof window === "undefined" ? 720 : window.innerHeight,
  }));
  const [toolBallPosition, setToolBallPosition] = useState<ToolBallPosition>(() =>
    readToolBallPosition(),
  );
  const [isDraggingToolBall, setIsDraggingToolBall] = useState(false);
  const deferredSearch = useDeferredValue(editor.searchQuery);
  const dragStateRef = useRef({
    pointerId: -1,
    startX: 0,
    startY: 0,
    moved: false,
  });
  const suppressClickUntilRef = useRef(0);
  const toolBallPositionRef = useRef(toolBallPosition);

  const drawerOpen = !editor.toolsCollapsed;
  const normalizedQuery = deferredSearch.trim().toLowerCase();
  const visibleTextEntries = editor.textEntries.filter((entry) => {
    if (!normalizedQuery) {
      return true;
    }

    return (
      entry.text.toLowerCase().includes(normalizedQuery) ||
      entry.key.toLowerCase().includes(normalizedQuery)
    );
  });
  const toolBallMetrics = getToolBallMetrics(viewport.width);
  const toolBallStyle = {
    left: `${clamp(
      toolBallPosition.x * viewport.width - toolBallMetrics.size / 2,
      toolBallMetrics.edgeGap,
      viewport.width - toolBallMetrics.size - toolBallMetrics.edgeGap,
    )}px`,
    top: `${clamp(
      toolBallPosition.y * viewport.height - toolBallMetrics.size / 2,
      toolBallMetrics.edgeGap,
      viewport.height - toolBallMetrics.size - toolBallMetrics.edgeGap,
    )}px`,
    width: `${toolBallMetrics.size}px`,
    height: `${toolBallMetrics.size}px`,
  };

  useEffect(() => {
    toolBallPositionRef.current = toolBallPosition;
  }, [toolBallPosition]);

  useEffect(() => {
    const handleResize = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };

    window.addEventListener("resize", handleResize, { passive: true });
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useEffect(() => {
    if (!drawerOpen) {
      return;
    }

    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        editor.toggleToolsCollapsed(true);
      }
    };

    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [drawerOpen, editor]);

  async function handleImportChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }

    await editor.importFile(file);
    event.target.value = "";
  }

  async function handleResetClick() {
    if (!editor.hasProject) {
      return;
    }

    const confirmed = window.confirm("确认清空当前项目及本地自动保存数据吗？");
    if (!confirmed) {
      return;
    }

    await editor.resetProject();
    setPartUrls({});
  }

  function openToolsDrawer() {
    editor.toggleToolsCollapsed(false);
  }

  function closeToolsDrawer() {
    editor.toggleToolsCollapsed(true);
  }

  function updateToolBallPosition(next: ToolBallPosition) {
    const clamped = {
      x: clamp(next.x, 0.04, 0.96),
      y: clamp(next.y, 0.08, 0.92),
    };

    toolBallPositionRef.current = clamped;
    setToolBallPosition(clamped);
  }

  function handleToolBallPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    setIsDraggingToolBall(true);
    if (typeof event.currentTarget.setPointerCapture === "function") {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  }

  function handleToolBallPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    if (dragStateRef.current.pointerId !== event.pointerId) {
      return;
    }

    const movedDistance = Math.hypot(
      event.clientX - dragStateRef.current.startX,
      event.clientY - dragStateRef.current.startY,
    );
    if (movedDistance >= TOOL_BALL_DRAG_THRESHOLD) {
      dragStateRef.current.moved = true;
    }

    if (!dragStateRef.current.moved) {
      return;
    }

    event.preventDefault();
    updateToolBallPosition({
      x: event.clientX / Math.max(1, viewport.width),
      y: event.clientY / Math.max(1, viewport.height),
    });
  }

  function finishToolBallPointer(event: ReactPointerEvent<HTMLButtonElement>) {
    if (dragStateRef.current.pointerId !== event.pointerId) {
      return;
    }

    if (
      typeof event.currentTarget.hasPointerCapture === "function" &&
      event.currentTarget.hasPointerCapture(event.pointerId)
    ) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    const moved = dragStateRef.current.moved;
    dragStateRef.current.pointerId = -1;
    dragStateRef.current.moved = false;
    setIsDraggingToolBall(false);

    if (moved) {
      writeToolBallPosition(toolBallPositionRef.current);
      suppressClickUntilRef.current = Date.now() + 240;
    }
  }

  function handleToolBallClick() {
    if (Date.now() < suppressClickUntilRef.current) {
      return;
    }

    openToolsDrawer();
  }

  return (
    <div className={styles.shell} data-collapsed={editor.toolsCollapsed ? "true" : "false"}>
      <main className={styles.main}>
        <section className={styles.workspace}>
          <div className={styles.previewCard}>
            <PreviewCanvas
              imageOverrides={editor.imageOverrides}
              onImageOverride={editor.applyImageOverride}
              onImageSelect={editor.setActiveImagePartId}
              onPartUrlsChange={setPartUrls}
              onStatus={editor.setStatusMessage}
              onTextEdit={editor.applyTextEdit}
              onTextEntriesChange={editor.setPreviewTextEntries}
              onTextSelect={editor.setActiveTextKey}
              parsedMht={editor.parsedMht}
              textPatches={editor.textPatches}
            />
          </div>
        </section>
      </main>

      {editor.toolsCollapsed ? (
        <button
          aria-label="打开工具"
          className={styles.toolButton}
          data-dragging={isDraggingToolBall ? "true" : "false"}
          style={toolBallStyle}
          type="button"
          onClick={handleToolBallClick}
          onPointerCancel={finishToolBallPointer}
          onPointerDown={handleToolBallPointerDown}
          onPointerMove={handleToolBallPointerMove}
          onPointerUp={finishToolBallPointer}
        />
      ) : null}

      {drawerOpen ? (
        <>
          <button
            aria-label="关闭工具抽屉"
            className={styles.drawerScrim}
            type="button"
            onClick={closeToolsDrawer}
          />

          <div aria-label="工具面板" aria-modal="true" className={styles.drawer} role="dialog">
            <div className={styles.drawerHeader}>
              <h2 className={styles.drawerTitle}>购物截图修改器</h2>
              <button className={styles.drawerCloseButton} type="button" onClick={closeToolsDrawer}>
                关闭
              </button>
            </div>

            <div className={styles.drawerBody}>
              <div className={styles.actions}>
                <input
                  ref={importInputRef}
                  accept=".mht,.mhtml,message/rfc822"
                  hidden
                  type="file"
                  onChange={handleImportChange}
                />
                <button
                  className={`${styles.surfaceButton} ${styles.actionButton}`}
                  data-tone="primary"
                  type="button"
                  onClick={() => importInputRef.current?.click()}
                >
                  导入
                </button>
                <button
                  className={`${styles.surfaceButton} ${styles.actionButton}`}
                  data-tone="secondary"
                  disabled={!editor.hasProject}
                  type="button"
                  onClick={() => void editor.exportProject()}
                >
                  导出
                </button>
                <button
                  className={`${styles.surfaceButton} ${styles.actionButton}`}
                  data-tone="ghost"
                  disabled={!editor.hasProject}
                  type="button"
                  onClick={() => void handleResetClick()}
                >
                  清空
                </button>
              </div>

              <div className={styles.tabRow}>
                <button
                  className={styles.tabButton}
                  data-active={editor.activeTab === "text" ? "true" : "false"}
                  type="button"
                  onClick={() => editor.switchTab("text")}
                >
                  文本编辑
                </button>
                <button
                  className={styles.tabButton}
                  data-active={editor.activeTab === "image" ? "true" : "false"}
                  type="button"
                  onClick={() => editor.switchTab("image")}
                >
                  图片编辑
                </button>
              </div>

              {editor.activeTab === "text" ? (
                <>
                  <label className={styles.searchField}>
                    <span>搜索文案</span>
                    <input
                      placeholder="输入关键词筛选文本节点"
                      type="text"
                      value={editor.searchQuery}
                      onChange={(event) => editor.setSearch(event.target.value)}
                    />
                  </label>

                  <div className={styles.itemList}>
                    {visibleTextEntries.length > 0 ? (
                      visibleTextEntries.map((entry, index) => (
                        <article
                          key={entry.key}
                          className={styles.itemCard}
                          data-selected={editor.selectedTextKey === entry.key ? "true" : "false"}
                        >
                          <header className={styles.itemHeader}>
                            <strong>#{index + 1}</strong>
                          </header>
                          <p className={styles.itemKey}>{entry.key}</p>
                          <textarea
                            className={styles.textarea}
                            rows={4}
                            value={entry.text}
                            onChange={(event) => editor.applyTextEdit(entry.key, event.target.value)}
                          />
                        </article>
                      ))
                    ) : (
                      <div className={styles.emptyState}>没有匹配的文本节点</div>
                    )}
                  </div>
                </>
              ) : (
                <div className={styles.itemList}>
                  {editor.imageEntries.length > 0 ? (
                    editor.imageEntries.map((entry) => (
                      <article
                        key={entry.partId}
                        className={styles.itemCard}
                        data-kind="image"
                        data-selected={editor.selectedImagePartId === entry.partId ? "true" : "false"}
                      >
                        <header className={styles.itemHeader}>
                          <strong>{entry.title}</strong>
                        </header>
                        <p className={styles.itemKey}>{entry.subtitle}</p>
                        <div className={styles.imagePreviewWrap}>
                          {partUrls[entry.partId] ? (
                            <img
                              alt={entry.subtitle}
                              className={styles.imagePreview}
                              src={partUrls[entry.partId]}
                            />
                          ) : (
                            <div className={styles.imageFallback}>暂无预览</div>
                          )}
                        </div>
                        <div className={styles.imageActions}>
                          <label className={styles.inlineUpload}>
                            <span>替换图片</span>
                            <input
                              accept="image/*"
                              type="file"
                              onChange={(event) => {
                                const file = event.target.files?.[0];
                                if (file) {
                                  void editor.applyImageOverride(entry.partId, file);
                                }
                                event.target.value = "";
                              }}
                            />
                          </label>
                          <button
                            className={styles.surfaceButton}
                            data-tone="ghost"
                            disabled={!editor.imageOverrides[entry.partId]}
                            type="button"
                            onClick={() => editor.resetImageOverride(entry.partId)}
                          >
                            恢复原图
                          </button>
                        </div>
                      </article>
                    ))
                  ) : (
                    <div className={styles.emptyState}>没有可替换的图片资源</div>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

export default App;
