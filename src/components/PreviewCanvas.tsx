import { useEffect, useRef } from "react";
import type { ChangeEvent, FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";

import {
  applyTextPatchesToDocument,
  buildSavedImageFileName,
  buildTextNodeXPath,
  CANVAS_SIZE,
  collectImageEntries,
  downloadBlob,
  extractUrlsFromCssValue,
  getEffectivePartPayload,
  getHtmlPart,
  injectCanvasLock,
  isEditableTextNode,
  normalizeReferenceUrl,
  parseHtmlDocument,
  resolveResourcePartId,
  rewriteCssUrls,
  serializeHtmlDocument,
  stripScriptNodes,
  toArrayBuffer,
} from "../lib/mht/core";
import type {
  ImageOverride,
  ParsedMht,
  Point,
  ScrollSnapshot,
  StatusTone,
  TextEntry,
} from "../types/editor";
import styles from "./PreviewCanvas.module.css";

const TAB_TEXT = "text";
const TAB_IMAGE = "image";
const LONG_PRESS_DELAY_MS = 520;
const LONG_PRESS_MOVE_TOLERANCE = 12;
const PINNED_BOTTOM_ATTR = "data-codex-pinned-bottom";
const PINNED_BOTTOM_STYLE_ID = "codex-pinned-bottom-style";
const BOTTOM_BAR_SELECTORS = [
  '[class*="orderdetailorderop"]',
  '[class*="orderop_v3"]',
  '[class*="orderop"]',
  '[class*="tradeop"]',
  '[class*="operation"]',
  "footer",
  "nav",
  '[role="navigation"]',
];
const BOTTOM_BAR_KEYWORDS = [
  "删除订单",
  "申请开票",
  "闲鱼转卖",
  "查看物流",
  "追加评价",
  "更多",
  "评价",
  "物流",
  "订单",
  "售后",
  "退款",
];

interface PreviewCanvasProps {
  parsedMht: ParsedMht | null;
  textPatches: Record<string, string>;
  imageOverrides: Record<string, ImageOverride>;
  onTextEntriesChange: (entries: TextEntry[]) => void;
  onPartUrlsChange: (urls: Record<string, string>) => void;
  onTextEdit: (key: string, value: string) => void;
  onImageOverride: (partId: string, file: File) => Promise<void> | void;
  onTextSelect: (key: string) => void;
  onImageSelect: (partId: string) => void;
  onStatus: (message: string, tone?: StatusTone) => void;
}

interface FrameBinding {
  doc: Document;
  handlers: Array<{
    type: string;
    handler: EventListener;
    options?: boolean | AddEventListenerOptions;
  }>;
}

interface RuntimeState {
  partUrlMap: Map<string, string>;
  previewUrlToPartId: Map<string, string>;
  objectUrls: Set<string>;
  frameTextNodeMap: Map<string, Text>;
  frameTextNodeReverseMap: WeakMap<Text, string>;
  frameTextNodeEntries: Array<{ key: string; node: Text }>;
  frameBinding: FrameBinding | null;
  canvasScale: number;
  inlineEditor: { key: string; originalValue: string } | null;
  pendingImagePartId: string;
  contextMenu: { open: boolean; x: number; y: number; partId: string };
  longPress: {
    timerId: number | null;
    startX: number;
    startY: number;
    moved: boolean;
    fired: boolean;
    partId: string;
    suppressClickUntil: number;
  };
}

const initialRuntimeState = (): RuntimeState => ({
  partUrlMap: new Map(),
  previewUrlToPartId: new Map(),
  objectUrls: new Set(),
  frameTextNodeMap: new Map(),
  frameTextNodeReverseMap: new WeakMap(),
  frameTextNodeEntries: [],
  frameBinding: null,
  canvasScale: 1,
  inlineEditor: null,
  pendingImagePartId: "",
  contextMenu: { open: false, x: 0, y: 0, partId: "" },
  longPress: {
    timerId: null,
    startX: 0,
    startY: 0,
    moved: false,
    fired: false,
    partId: "",
    suppressClickUntil: 0,
  },
});

export function PreviewCanvas({
  parsedMht,
  textPatches,
  imageOverrides,
  onTextEntriesChange,
  onPartUrlsChange,
  onTextEdit,
  onImageOverride,
  onTextSelect,
  onImageSelect,
  onStatus,
}: PreviewCanvasProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const canvasStageRef = useRef<HTMLDivElement | null>(null);
  const canvasScaleWrapRef = useRef<HTMLDivElement | null>(null);
  const inlineEditorRef = useRef<HTMLTextAreaElement | null>(null);
  const directImageInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<RuntimeState>(initialRuntimeState());
  const pendingRestoreScrollRef = useRef<ScrollSnapshot | null>(null);
  const callbacksRef = useRef({
    onTextEntriesChange,
    onPartUrlsChange,
    onTextEdit,
    onImageOverride,
    onTextSelect,
    onImageSelect,
    onStatus,
  });
  const lifecycleRef = useRef({
    unbindFrameSelectionEvents,
    revokeObjectUrls,
    renderPreview,
    resetPreview,
  });

  callbacksRef.current = {
    onTextEntriesChange,
    onPartUrlsChange,
    onTextEdit,
    onImageOverride,
    onTextSelect,
    onImageSelect,
    onStatus,
  };
  lifecycleRef.current = {
    unbindFrameSelectionEvents,
    revokeObjectUrls,
    renderPreview,
    resetPreview,
  };

  useEffect(() => {
    const handleResize = () => {
      applyMobileCanvasScale();
      hideImageContextMenu();
    };
    const handleScroll = () => hideImageContextMenu();
    const handlePointerDown = (event: PointerEvent) => {
      if (!runtimeRef.current.contextMenu.open || !menuRef.current) {
        return;
      }
      if (menuRef.current.contains(event.target as Node)) {
        return;
      }
      hideImageContextMenu();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        hideImageContextMenu();
      }
    };

    window.addEventListener("resize", handleResize, { passive: true });
    window.addEventListener("scroll", handleScroll, { passive: true, capture: true });
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    applyMobileCanvasScale();

    return () => {
      window.removeEventListener("resize", handleResize);
      window.removeEventListener("scroll", handleScroll, true);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      lifecycleRef.current.unbindFrameSelectionEvents();
      lifecycleRef.current.revokeObjectUrls();
    };
  }, []);

  useEffect(() => {
    if (!parsedMht) {
      lifecycleRef.current.resetPreview();
      return;
    }

    void lifecycleRef.current.renderPreview();
  }, [parsedMht, imageOverrides]);

  useEffect(() => {
    const frameDoc = iframeRef.current?.contentDocument;
    if (!frameDoc) {
      return;
    }

    for (const [key, value] of Object.entries(textPatches)) {
      const textNode = runtimeRef.current.frameTextNodeMap.get(key);
      if (textNode) {
        textNode.nodeValue = value;
      }
    }
  }, [textPatches]);

  async function renderPreview() {
    if (!parsedMht || !iframeRef.current) {
      return;
    }

    hideImageContextMenu();
    clearLongPressState();
    closeInlineTextEditor(true);
    prepareResourceBlobUrls();

    const htmlPart = getHtmlPart(parsedMht);
    if (!htmlPart.text) {
      throw new Error("HTML part 为空");
    }

    const doc = parseHtmlDocument(htmlPart.text);
    stripScriptNodes(doc);
    injectCanvasLock(doc);
    applyTextPatchesToDocument(doc, textPatches);
    rewriteDocumentResourceUrls(doc);
    await setIframeSrcdoc(serializeHtmlDocument(doc));

    const frameDoc = iframeRef.current.contentDocument;
    if (!frameDoc) {
      return;
    }

    applyPersistentBottomBar(frameDoc);
    applyMobileCanvasScale();
    collectEditableTextNodes();
    bindFrameSelectionEvents();
    callbacksRef.current.onPartUrlsChange(Object.fromEntries(runtimeRef.current.partUrlMap));

    if (pendingRestoreScrollRef.current) {
      restoreFrameScrollLater(frameDoc, pendingRestoreScrollRef.current);
      pendingRestoreScrollRef.current = null;
    }
  }

  function resetPreview() {
    unbindFrameSelectionEvents();
    revokeObjectUrls();
    runtimeRef.current.partUrlMap.clear();
    runtimeRef.current.previewUrlToPartId.clear();
    runtimeRef.current.frameTextNodeMap.clear();
    runtimeRef.current.frameTextNodeReverseMap = new WeakMap();
    runtimeRef.current.frameTextNodeEntries = [];
    callbacksRef.current.onTextEntriesChange([]);
    callbacksRef.current.onPartUrlsChange({});
    setPreviewPlaceholder();
  }

  function prepareResourceBlobUrls() {
    if (!parsedMht) {
      return;
    }

    revokeObjectUrls();
    runtimeRef.current.partUrlMap.clear();
    runtimeRef.current.previewUrlToPartId.clear();
    const binaryUrlMap = new Map<string, string>();
    const cssPartIds: string[] = [];

    for (const part of parsedMht.parts) {
      if (part.id === parsedMht.htmlPartId) {
        continue;
      }
      if (part.contentType.startsWith("text/css")) {
        cssPartIds.push(part.id);
        continue;
      }

      const effective = getEffectivePartPayload(parsedMht, imageOverrides, part.id);
      const blobUrl = createObjectUrl(
        new Blob([toArrayBuffer(effective.bytes)], {
          type: effective.mimeType || "application/octet-stream",
        }),
      );
      binaryUrlMap.set(part.id, blobUrl);
      runtimeRef.current.partUrlMap.set(part.id, blobUrl);
      runtimeRef.current.previewUrlToPartId.set(blobUrl, part.id);
    }

    for (const partId of cssPartIds) {
      const part = parsedMht.indexes.byPartId.get(partId);
      if (!part) {
        continue;
      }

      const effective = getEffectivePartPayload(parsedMht, imageOverrides, part.id);
      const cssText = new TextDecoder(part.charset || "utf-8").decode(effective.bytes);
      const rewrittenCss = rewriteCssUrls(cssText, (reference) => {
        const resolvedPartId = resolveResourcePartId(reference, parsedMht.indexes);
        if (!resolvedPartId) {
          return null;
        }

        return (
          binaryUrlMap.get(resolvedPartId) ||
          runtimeRef.current.partUrlMap.get(resolvedPartId) ||
          null
        );
      });
      const cssBlobUrl = createObjectUrl(
        new Blob([rewrittenCss], { type: "text/css;charset=UTF-8" }),
      );
      runtimeRef.current.partUrlMap.set(part.id, cssBlobUrl);
    }
  }

  function rewriteDocumentResourceUrls(doc: Document) {
    for (const node of Array.from(doc.querySelectorAll("*"))) {
      rewriteNodeUrlAttribute(node, "src");
      rewriteNodeUrlAttribute(node, "poster");
      rewriteNodeUrlAttribute(node, "data");
      rewriteHrefIfNeeded(node);
      rewriteNodeUrlAttribute(node, "xlink:href");
      rewriteNodeSrcset(node);
      rewriteInlineStyleAttribute(node);
    }

    for (const styleNode of Array.from(doc.querySelectorAll("style"))) {
      const styleText = styleNode.textContent || "";
      styleNode.textContent = rewriteCssUrls(styleText, resolvePreviewUrl);
    }
  }
  function rewriteNodeUrlAttribute(node: Element, attributeName: string) {
    if (!node.hasAttribute(attributeName)) {
      return;
    }

    const rewritten = resolvePreviewUrl(node.getAttribute(attributeName) || "");
    if (rewritten) {
      node.setAttribute(attributeName, rewritten);
    }
  }

  function rewriteHrefIfNeeded(node: Element) {
    if (!node.hasAttribute("href")) {
      return;
    }

    const tagName = node.tagName.toLowerCase();
    if (tagName !== "link" && tagName !== "image") {
      return;
    }

    const rewritten = resolvePreviewUrl(node.getAttribute("href") || "");
    if (rewritten) {
      node.setAttribute("href", rewritten);
    }
  }

  function rewriteNodeSrcset(node: Element) {
    if (!node.hasAttribute("srcset")) {
      return;
    }

    const rewritten = (node.getAttribute("srcset") || "")
      .split(",")
      .map((item) => {
        const trimmed = item.trim();
        if (!trimmed) {
          return trimmed;
        }
        const parts = trimmed.split(/\s+/);
        const rawUrl = parts.shift() || "";
        return [resolvePreviewUrl(rawUrl) || rawUrl, ...parts].join(" ");
      })
      .join(", ");

    node.setAttribute("srcset", rewritten);
  }

  function rewriteInlineStyleAttribute(node: Element) {
    if (!node.hasAttribute("style")) {
      return;
    }
    node.setAttribute(
      "style",
      rewriteCssUrls(node.getAttribute("style") || "", resolvePreviewUrl),
    );
  }

  function resolvePreviewUrl(reference: string) {
    if (!parsedMht) {
      return null;
    }

    const partId = resolveResourcePartId(reference, parsedMht.indexes);
    return partId ? runtimeRef.current.partUrlMap.get(partId) || null : null;
  }

  function collectEditableTextNodes() {
    runtimeRef.current.frameTextNodeMap.clear();
    runtimeRef.current.frameTextNodeReverseMap = new WeakMap();
    runtimeRef.current.frameTextNodeEntries = [];

    const frameDoc = iframeRef.current?.contentDocument;
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameDoc || !frameWindow) {
      callbacksRef.current.onTextEntriesChange([]);
      return;
    }

    const root = frameDoc.body || frameDoc.documentElement;
    const walker = frameDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const entries: TextEntry[] = [];

    let node = walker.nextNode();
    while (node) {
      if (isTextNode(node) && isEditableTextNode(node, frameWindow)) {
        const xpath = buildTextNodeXPath(node);
        if (xpath) {
          runtimeRef.current.frameTextNodeMap.set(xpath, node);
          runtimeRef.current.frameTextNodeReverseMap.set(node, xpath);
          runtimeRef.current.frameTextNodeEntries.push({ key: xpath, node });
          entries.push({ key: xpath, text: node.nodeValue || "" });
        }
      }
      node = walker.nextNode();
    }

    callbacksRef.current.onTextEntriesChange(entries);
  }
  function bindFrameSelectionEvents() {
    unbindFrameSelectionEvents();
    const frameDoc = iframeRef.current?.contentDocument;
    if (!frameDoc || !frameDoc.defaultView) {
      return;
    }

    runtimeRef.current.frameBinding = { doc: frameDoc, handlers: [] };

    const onFrameClick: EventListener = (event) => {
      const mouseEvent = asMouseLikeEvent(event);
      if (!mouseEvent) {
        return;
      }

      if (Date.now() < runtimeRef.current.longPress.suppressClickUntil) {
        mouseEvent.preventDefault();
        mouseEvent.stopPropagation();
        return;
      }

      const element = toElementTarget(mouseEvent.target, frameDoc);
      if (!element) {
        return;
      }

      handleEditableSelection(
        element,
        frameDoc,
        { x: mouseEvent.clientX, y: mouseEvent.clientY },
        mouseEvent,
      );
    };

    addFrameBoundEvent(frameDoc, "click", onFrameClick, true);
    bindFrameContextSaveEvents(frameDoc);
  }

  function unbindFrameSelectionEvents() {
    if (!runtimeRef.current.frameBinding) {
      return;
    }

    for (const binding of runtimeRef.current.frameBinding.handlers) {
      runtimeRef.current.frameBinding.doc.removeEventListener(
        binding.type,
        binding.handler,
        binding.options,
      );
    }

    runtimeRef.current.frameBinding = null;
    clearLongPressState();
  }
  function openInlineTextEditor(key: string) {
    const frameDoc = iframeRef.current?.contentDocument;
    const inlineEditor = inlineEditorRef.current;
    const textNode = runtimeRef.current.frameTextNodeMap.get(key);
    if (!frameDoc || !inlineEditor || !textNode) {
      return;
    }

    const rect = getTextNodeRect(textNode, frameDoc);
    if (!rect) {
      return;
    }

    const left = clamp(rect.left - 4, 2, CANVAS_SIZE.width - 130);
    const top = clamp(rect.top - 4, 2, CANVAS_SIZE.height - 40);
    const width = clamp(rect.width + 20, 120, CANVAS_SIZE.width - left - 2);
    const height = clamp(rect.height + 14, 34, 180);

    inlineEditor.style.left = `${left}px`;
    inlineEditor.style.top = `${top}px`;
    inlineEditor.style.width = `${width}px`;
    inlineEditor.style.height = `${height}px`;
    inlineEditor.value = textNode.nodeValue || "";
    inlineEditor.dataset.key = key;
    inlineEditor.classList.add(styles.open);
    runtimeRef.current.inlineEditor = { key, originalValue: textNode.nodeValue || "" };
    inlineEditor.focus();
    inlineEditor.setSelectionRange(inlineEditor.value.length, inlineEditor.value.length);
  }

  function closeInlineTextEditor(commit: boolean) {
    const inlineEditor = inlineEditorRef.current;
    if (!inlineEditor || !runtimeRef.current.inlineEditor) {
      inlineEditor?.classList.remove(styles.open);
      runtimeRef.current.inlineEditor = null;
      return;
    }

    const { key, originalValue } = runtimeRef.current.inlineEditor;
    const value = inlineEditor.value;
    inlineEditor.classList.remove(styles.open);
    inlineEditor.dataset.key = "";
    runtimeRef.current.inlineEditor = null;

    if (commit && key) {
      callbacksRef.current.onTextEdit(key, value);
      return;
    }

    if (!commit && key) {
      const textNode = runtimeRef.current.frameTextNodeMap.get(key);
      if (textNode) {
        textNode.nodeValue = originalValue;
      }
    }
  }

  function triggerDirectImageReplace(partId: string) {
    const input = directImageInputRef.current;
    if (!input) {
      return;
    }

    runtimeRef.current.pendingImagePartId = partId;
    pendingRestoreScrollRef.current = iframeRef.current?.contentDocument
      ? snapshotFrameScroll(iframeRef.current.contentDocument)
      : null;
    input.value = "";
    input.click();
  }
  function hideImageContextMenu() {
    const menu = menuRef.current;
    if (!menu) {
      return;
    }
    menu.classList.remove(styles.menuOpen);
    menu.hidden = true;
    runtimeRef.current.contextMenu.open = false;
    runtimeRef.current.contextMenu.partId = "";
  }

  function cancelLongPressTimer() {
    if (runtimeRef.current.longPress.timerId != null) {
      window.clearTimeout(runtimeRef.current.longPress.timerId);
    }
    runtimeRef.current.longPress.timerId = null;
  }

  function clearLongPressState() {
    cancelLongPressTimer();
    runtimeRef.current.longPress.moved = false;
    runtimeRef.current.longPress.fired = false;
    runtimeRef.current.longPress.partId = "";
  }
  function revokeObjectUrls() {
    for (const url of runtimeRef.current.objectUrls) {
      URL.revokeObjectURL(url);
    }
    runtimeRef.current.objectUrls.clear();
  }

  function createObjectUrl(blob: Blob) {
    const url = URL.createObjectURL(blob);
    runtimeRef.current.objectUrls.add(url);
    return url;
  }

  function setPreviewPlaceholder() {
    if (!iframeRef.current) {
      return;
    }

    iframeRef.current.srcdoc = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;display:grid;place-items:center;width:100%;height:100%;background:#f7f9fc;color:#667085;font-family:Microsoft YaHei,Arial,sans-serif;">
  请先导入 .mht 文件
</body>
</html>`;
  }

  function setIframeSrcdoc(html: string) {
    return new Promise<void>((resolve) => {
      const iframe = iframeRef.current;
      if (!iframe) {
        resolve();
        return;
      }

      let resolved = false;
      const finish = () => {
        if (resolved) {
          return;
        }
        resolved = true;
        resolve();
      };
      const onLoad = () => {
        iframe.removeEventListener("load", onLoad);
        finish();
      };

      iframe.addEventListener("load", onLoad, { once: true });
      iframe.srcdoc = html;
      window.setTimeout(finish, 1000);
    });
  }
  function restoreFrameScrollLater(frameDoc: Document, snapshot: ScrollSnapshot) {
    const restore = () => restoreFrameScroll(frameDoc, snapshot);
    restore();
    frameDoc.defaultView?.requestAnimationFrame(restore);
    frameDoc.defaultView?.setTimeout(restore, 50);
  }
  function applyMobileCanvasScale() {
    const stage = canvasStageRef.current;
    const wrap = canvasScaleWrapRef.current;
    if (!stage || !wrap) {
      return;
    }

    const stageWidth = stage.clientWidth || CANVAS_SIZE.width;
    const available = Math.max(1, stageWidth - 4);
    const scale = Math.min(1, available / CANVAS_SIZE.width);
    runtimeRef.current.canvasScale = scale;
    stage.style.setProperty("--canvas-scale", String(scale));
    wrap.style.width = `${CANVAS_SIZE.width * scale}px`;
    wrap.style.height = `${CANVAS_SIZE.height * scale}px`;
  }

  function handleInlineEditorInput(event: FormEvent<HTMLTextAreaElement>) {
    const current = runtimeRef.current.inlineEditor;
    if (!current) {
      return;
    }

    const textNode = runtimeRef.current.frameTextNodeMap.get(current.key);
    if (textNode) {
      textNode.nodeValue = event.currentTarget.value;
    }
  }

  function handleInlineEditorKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      closeInlineTextEditor(false);
      return;
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      closeInlineTextEditor(true);
    }
  }

  async function handleDirectImageInputChange(event: ChangeEvent<HTMLInputElement>) {
    const partId = runtimeRef.current.pendingImagePartId;
    runtimeRef.current.pendingImagePartId = "";
    const file = event.target.files?.[0];

    if (!partId || !file) {
      return;
    }

    try {
      callbacksRef.current.onStatus(`正在替换图片: ${file.name}`);
      await callbacksRef.current.onImageOverride(partId, file);
      callbacksRef.current.onStatus("图片已替换", "success");
    } catch (error) {
      callbacksRef.current.onStatus(
        `图片替换失败: ${error instanceof Error ? error.message : "未知错误"}`,
        "error",
      );
    } finally {
      event.target.value = "";
    }
  }
  function handleSaveImageMenuClick() {
    const partId = runtimeRef.current.contextMenu.partId;
    if (!partId || !parsedMht) {
      hideImageContextMenu();
      return;
    }

    try {
      const effective = getEffectivePartPayload(parsedMht, imageOverrides, partId);
      const filename = buildSavedImageFileName(
        partId,
        parsedMht.indexes.byPartId.get(partId),
        effective.mimeType,
        collectImageEntries(parsedMht.parts),
      );
      downloadBlob(
        new Blob([toArrayBuffer(effective.bytes)], {
          type: effective.mimeType || "application/octet-stream",
        }),
        filename,
      );
      callbacksRef.current.onStatus(`已保存图片: ${filename}`, "success");
    } catch (error) {
      callbacksRef.current.onStatus(
        `保存图片失败: ${error instanceof Error ? error.message : "未知错误"}`,
        "error",
      );
    } finally {
      hideImageContextMenu();
    }
  }

  function snapshotFrameScroll(frameDoc: Document): ScrollSnapshot {
    const scroller = getFrameScroller(frameDoc);
    return {
      left: scroller ? scroller.scrollLeft : 0,
      top: scroller ? scroller.scrollTop : 0,
    };
  }

  function restoreFrameScroll(frameDoc: Document, snapshot: ScrollSnapshot) {
    const scroller = getFrameScroller(frameDoc);
    if (scroller) {
      scroller.scrollLeft = snapshot.left;
      scroller.scrollTop = snapshot.top;
    }
  }

  function getFrameScroller(frameDoc: Document) {
    return frameDoc.scrollingElement || frameDoc.documentElement || frameDoc.body;
  }

  function getTextNodeRect(textNode: Text, frameDoc: Document) {
    const range = frameDoc.createRange();
    range.selectNodeContents(textNode);
    const rect = range.getBoundingClientRect();
    return rect.width || rect.height ? rect : null;
  }

  function clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(max, value));
  }

  function handleEditableSelection(
    element: Element,
    frameDoc: Document,
    point: Point,
    nativeEvent?: Event,
  ) {
    hideImageContextMenu();
    const scrollSnapshot = snapshotFrameScroll(frameDoc);

    if (element.closest("a")) {
      nativeEvent?.preventDefault();
    }

    const hit = resolveEditableTargetAtPoint(element, frameDoc, point);
    if (!hit) {
      closeInlineTextEditor(false);
      restoreFrameScrollLater(frameDoc, scrollSnapshot);
      return false;
    }

    nativeEvent?.preventDefault();
    nativeEvent?.stopPropagation();

    if (hit.type === TAB_TEXT) {
      callbacksRef.current.onTextSelect(hit.key);
      closeInlineTextEditor(true);
      openInlineTextEditor(hit.key);
      restoreFrameScrollLater(frameDoc, scrollSnapshot);
      return true;
    }

    callbacksRef.current.onImageSelect(hit.key);
    closeInlineTextEditor(true);
    triggerDirectImageReplace(hit.key);
    restoreFrameScrollLater(frameDoc, scrollSnapshot);
    return true;
  }

  function resolveEditableTargetAtPoint(
    element: Element,
    frameDoc: Document,
    point: Point,
  ) {
    const pointElement = getFrameElementAtPoint(point.x, point.y, frameDoc) || element;
    const imagePartId =
      resolveImagePartIdFromClick(pointElement, frameDoc) ||
      (pointElement !== element ? resolveImagePartIdFromClick(element, frameDoc) : "");
    if (imagePartId) {
      return { type: TAB_IMAGE, key: imagePartId };
    }

    const textKey =
      resolveTextKeyFromPoint(point.x, point.y, pointElement, frameDoc) ||
      (pointElement !== element ? resolveTextKeyFromPoint(point.x, point.y, element, frameDoc) : "");
    return textKey ? { type: TAB_TEXT, key: textKey } : null;
  }

  function resolveTextKeyFromPoint(x: number, y: number, element: Element, frameDoc: Document) {
    const fromCaret = resolveTextKeyFromCaretPoint(x, y, frameDoc);
    if (fromCaret) {
      return fromCaret;
    }

    const fromElement = findTextKeyByPointInElement(
      element,
      x,
      y,
      frameDoc,
      28,
    );
    if (fromElement) {
      return fromElement;
    }

    const fromNeighbor = findMappedTextKeyFromNeighbor(element, frameDoc);
    if (fromNeighbor) {
      return fromNeighbor;
    }

    return findNearestTextKeyByPoint(x, y, frameDoc, 52);
  }

  function resolveTextKeyFromCaretPoint(x: number, y: number, frameDoc: Document) {
    const docWithCaret = frameDoc as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };

    let caretNode: Node | null = null;
    if (typeof docWithCaret.caretPositionFromPoint === "function") {
      caretNode = docWithCaret.caretPositionFromPoint(x, y)?.offsetNode || null;
    } else if (typeof docWithCaret.caretRangeFromPoint === "function") {
      caretNode = docWithCaret.caretRangeFromPoint(x, y)?.startContainer || null;
    }

    return resolveTextKeyFromNode(caretNode, frameDoc);
  }

  function resolveTextKeyFromNode(node: Node | null, frameDoc: Document) {
    const frameWindow = frameDoc.defaultView;
    if (!node || !frameWindow) {
      return "";
    }

    if (node instanceof frameWindow.Text) {
      return runtimeRef.current.frameTextNodeReverseMap.get(node) || "";
    }

    if (node instanceof frameWindow.Element) {
      return findMappedTextKeyInElement(node, frameDoc, 80);
    }

    return "";
  }

  function findMappedTextKeyInElement(element: Element, frameDoc: Document, maxVisit: number) {
    const direct = findMappedDirectTextKey(element, frameDoc);
    if (direct) {
      return direct;
    }

    const walker = frameDoc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let visited = 0;
    let node = walker.nextNode();

    while (node && visited < maxVisit) {
      if (isTextNode(node)) {
        const key = runtimeRef.current.frameTextNodeReverseMap.get(node);
        if (key) {
          return key;
        }
      }
      visited += 1;
      node = walker.nextNode();
    }

    return "";
  }

  function findMappedDirectTextKey(element: Element, frameDoc: Document) {
    const frameWindow = frameDoc.defaultView;
    if (!frameWindow) {
      return "";
    }

    for (const child of Array.from(element.childNodes)) {
      if (child instanceof frameWindow.Text) {
        const key = runtimeRef.current.frameTextNodeReverseMap.get(child);
        if (key) {
          return key;
        }
      }
    }

    return "";
  }

  function findMappedTextKeyFromNeighbor(element: Element, frameDoc: Document) {
    let current: Element | null = element;
    let depth = 0;

    while (current && depth <= 3) {
      for (const sibling of [current.previousElementSibling, current.nextElementSibling]) {
        if (!sibling) {
          continue;
        }

        const key = findMappedTextKeyInElement(sibling, frameDoc, 60);
        if (key) {
          return key;
        }
      }

      current = current.parentElement;
      depth += 1;
    }

    return "";
  }

  function findTextKeyByPointInElement(
    element: Element,
    x: number,
    y: number,
    frameDoc: Document,
    maxDistance: number,
  ) {
    const walker = frameDoc.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let bestKey = "";
    let bestDistance = Number.POSITIVE_INFINITY;
    let visited = 0;
    let node = walker.nextNode();

    while (node && visited < 240) {
      if (isTextNode(node)) {
        const key = runtimeRef.current.frameTextNodeReverseMap.get(node);
        if (key) {
          const rect = getTextNodeRect(node, frameDoc);
          if (rect) {
            const distance = distancePointToRect(x, y, rect);
            if (distance < bestDistance) {
              bestDistance = distance;
              bestKey = key;
            }
          }
        }
      }
      visited += 1;
      node = walker.nextNode();
    }

    return bestDistance <= maxDistance ? bestKey : "";
  }

  function findNearestTextKeyByPoint(
    x: number,
    y: number,
    frameDoc: Document,
    maxDistance: number,
  ) {
    let bestKey = "";
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const entry of runtimeRef.current.frameTextNodeEntries) {
      const rect = getTextNodeRect(entry.node, frameDoc);
      if (!rect) {
        continue;
      }

      const distance = distancePointToRect(x, y, rect);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestKey = entry.key;
      }
    }

    return bestDistance <= maxDistance ? bestKey : "";
  }

  function resolveImagePartIdFromClick(element: Element, frameDoc: Document) {
    let current: Element | null = element;
    while (current) {
      for (const reference of collectImageRefsFromElement(current, frameDoc)) {
        const partId = resolvePartIdFromReference(reference);
        if (partId && isImagePartId(partId)) {
          return partId;
        }
      }
      current = current.parentElement;
    }
    return "";
  }

  function collectImageRefsFromElement(element: Element, frameDoc: Document) {
    const references: string[] = [];
    const imageElement = element as HTMLImageElement;

    if (element.tagName.toLowerCase() === "img") {
      if (imageElement.currentSrc) {
        references.push(imageElement.currentSrc);
      }
      if (element.getAttribute("src")) {
        references.push(element.getAttribute("src") || "");
      }
    }

    for (const attr of ["src", "poster", "data", "href", "xlink:href"]) {
      if (element.hasAttribute(attr)) {
        references.push(element.getAttribute(attr) || "");
      }
    }

    if (element.hasAttribute("style")) {
      references.push(...extractUrlsFromCssValue(element.getAttribute("style") || ""));
    }

    if (frameDoc.defaultView) {
      const computed = frameDoc.defaultView.getComputedStyle(element);
      references.push(...extractUrlsFromCssValue(computed.backgroundImage || ""));
      references.push(...extractUrlsFromCssValue(computed.background || ""));
    }

    return references.filter(Boolean);
  }

  function resolvePartIdFromReference(reference: string) {
    const normalized = normalizeReferenceUrl(reference);
    if (!normalized) {
      return "";
    }

    if (runtimeRef.current.previewUrlToPartId.has(normalized)) {
      return runtimeRef.current.previewUrlToPartId.get(normalized) || "";
    }

    return parsedMht ? resolveResourcePartId(normalized, parsedMht.indexes) || "" : "";
  }

  function isImagePartId(partId: string) {
    return Boolean(parsedMht?.indexes.byPartId.get(partId)?.contentType.startsWith("image/"));
  }

  function resolveSavableMainImageTarget(eventOrElement: Event | Element, frameDoc: Document) {
    let element: Element | null =
      isDomEventLike(eventOrElement)
        ? toElementTarget(eventOrElement.target, frameDoc)
        : isElementNode(eventOrElement)
          ? eventOrElement
          : null;

    while (element) {
      if (isImageLikeElement(element, frameDoc) && isOrderMainImageArea(element) && !isExcludedImageArea(element)) {
        const partId = resolveImagePartIdFromClick(element, frameDoc);
        if (partId && isImagePartId(partId)) {
          return { partId, element };
        }
      }
      element = element.parentElement;
    }

    return null;
  }

  function toElementTarget(target: EventTarget | null, frameDoc: Document) {
    const frameWindow = frameDoc.defaultView;
    if (!target || !frameWindow) {
      return null;
    }
    if (target instanceof frameWindow.Element) {
      return target;
    }
    if (target instanceof frameWindow.Text) {
      return target.parentElement;
    }
    return null;
  }

  function isImageLikeElement(element: Element, frameDoc: Document) {
    if (element.tagName.toLowerCase() === "img") {
      return true;
    }
    const computed = frameDoc.defaultView?.getComputedStyle(element);
    return Boolean(computed?.backgroundImage && computed.backgroundImage !== "none");
  }

  function isOrderMainImageArea(element: Element) {
    let current: Element | null = element;
    while (current) {
      const identity = `${current.id || ""} ${current.className || ""}`.toLowerCase();
      if (/(orderinfo|orderview|orderlineview|orderdetailitem|item_v3|neworderdetailh5)/.test(identity)) {
        return true;
      }
      current = current.parentElement;
    }
    return false;
  }

  function isExcludedImageArea(element: Element) {
    let current: Element | null = element;
    while (current) {
      if ((current as HTMLElement).getAttribute?.(PINNED_BOTTOM_ATTR) === "1") {
        return true;
      }
      const identity = `${current.id || ""} ${current.className || ""}`.toLowerCase();
      if (/(recommend|guess|tuijian|banner|advert|ad-|tb-navigation|orderop|operation|navibar|myservice|hasproblems)/.test(identity)) {
        return true;
      }
      current = current.parentElement;
    }
    return false;
  }

  function distancePointToRect(x: number, y: number, rect: DOMRect) {
    const dx = x < rect.left ? rect.left - x : x > rect.right ? x - rect.right : 0;
    const dy = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    return Math.hypot(dx, dy);
  }

  function addFrameBoundEvent(
    frameDoc: Document,
    type: string,
    handler: EventListener,
    options?: boolean | AddEventListenerOptions,
  ) {
    frameDoc.addEventListener(type, handler, options);
    runtimeRef.current.frameBinding?.handlers.push({ type, handler, options });
  }

  function bindFrameContextSaveEvents(frameDoc: Document) {
    const onFrameContextMenu: EventListener = (event) => {
      const mouseEvent = asMouseLikeEvent(event);
      if (!mouseEvent) {
        return;
      }

      const target = resolveSavableMainImageTarget(mouseEvent, frameDoc);
      if (!target) {
        hideImageContextMenu();
        return;
      }

      mouseEvent.preventDefault();
      mouseEvent.stopPropagation();
      const point = mapFramePointToViewport(mouseEvent.clientX, mouseEvent.clientY);
      showImageContextMenu(point.x, point.y, target.partId);
    };

    const onFrameTouchStart: EventListener = (event) => {
      const touchEvent = asTouchLikeEvent(event);
      if (!touchEvent || touchEvent.touches.length !== 1) {
        clearLongPressState();
        return;
      }

      const touch = touchEvent.touches[0];
      clearLongPressState();
      runtimeRef.current.longPress.startX = touch.clientX;
      runtimeRef.current.longPress.startY = touch.clientY;
      runtimeRef.current.longPress.moved = false;
      runtimeRef.current.longPress.fired = false;
      const touchElement = getFrameElementAtPoint(touch.clientX, touch.clientY, frameDoc);
      const touchTarget = touchElement
        ? resolveSavableMainImageTarget(touchElement, frameDoc)
        : null;
      if (!touchTarget) {
        return;
      }

      runtimeRef.current.longPress.partId = touchTarget.partId;
      runtimeRef.current.longPress.timerId = window.setTimeout(() => {
        runtimeRef.current.longPress.fired = true;
        runtimeRef.current.longPress.suppressClickUntil = Date.now() + 700;
        const point = mapFramePointToViewport(touch.clientX, touch.clientY);
        showImageContextMenu(point.x, point.y, touchTarget.partId);
      }, LONG_PRESS_DELAY_MS);
    };

    const onFrameTouchMove: EventListener = (event) => {
      const touchEvent = asTouchLikeEvent(event);
      if (!touchEvent || touchEvent.touches.length !== 1) {
        clearLongPressState();
        return;
      }

      const touch = touchEvent.touches[0];
      const moved = Math.hypot(
        touch.clientX - runtimeRef.current.longPress.startX,
        touch.clientY - runtimeRef.current.longPress.startY,
      );

      if (moved > LONG_PRESS_MOVE_TOLERANCE) {
        runtimeRef.current.longPress.moved = true;
        cancelLongPressTimer();
      }
    };

    const onFrameTouchEnd: EventListener = (event) => {
      const touchEvent = asTouchLikeEvent(event);
      if (!touchEvent) {
        clearLongPressState();
        return;
      }

      if (runtimeRef.current.longPress.fired) {
        touchEvent.preventDefault();
        touchEvent.stopPropagation();
        runtimeRef.current.longPress.suppressClickUntil = Date.now() + 700;
        clearLongPressState();
        return;
      }

      const touch = touchEvent.changedTouches[0];
      const moved = runtimeRef.current.longPress.moved;
      clearLongPressState();

      if (!touch || moved) {
        return;
      }

      const element =
        getFrameElementAtPoint(touch.clientX, touch.clientY, frameDoc) ||
        toElementTarget(touchEvent.target, frameDoc);
      if (!element) {
        return;
      }

      const handled = handleEditableSelection(
        element,
        frameDoc,
        { x: touch.clientX, y: touch.clientY },
        touchEvent,
      );
      if (handled) {
        runtimeRef.current.longPress.suppressClickUntil = Date.now() + 700;
      }
    };

    addFrameBoundEvent(frameDoc, "contextmenu", onFrameContextMenu, true);
    addFrameBoundEvent(frameDoc, "touchstart", onFrameTouchStart, {
      capture: true,
      passive: true,
    });
    addFrameBoundEvent(frameDoc, "touchmove", onFrameTouchMove, {
      capture: true,
      passive: true,
    });
    addFrameBoundEvent(frameDoc, "touchend", onFrameTouchEnd, {
      capture: true,
      passive: false,
    });
    addFrameBoundEvent(frameDoc, "touchcancel", onFrameTouchEnd, {
      capture: true,
      passive: false,
    });
  }

  function showImageContextMenu(x: number, y: number, partId: string) {
    const menu = menuRef.current;
    if (!menu || !partId) {
      return;
    }

    menu.hidden = false;
    menu.classList.add(styles.menuOpen);
    menu.style.left = "0px";
    menu.style.top = "0px";
    const rect = menu.getBoundingClientRect();
    const maxX = Math.max(8, window.innerWidth - rect.width - 8);
    const maxY = Math.max(8, window.innerHeight - rect.height - 8);
    const nextX = clamp(x, 8, maxX);
    const nextY = clamp(y, 8, maxY);
    menu.style.left = `${nextX}px`;
    menu.style.top = `${nextY}px`;
    runtimeRef.current.contextMenu = { open: true, x: nextX, y: nextY, partId };
  }

  function mapFramePointToViewport(frameX: number, frameY: number): Point {
    const frameRect = iframeRef.current?.getBoundingClientRect();
    const scale =
      frameRect && frameRect.width > 0
        ? frameRect.width / CANVAS_SIZE.width
        : runtimeRef.current.canvasScale || 1;

    return {
      x: Math.round((frameRect?.left || 0) + frameX * scale),
      y: Math.round((frameRect?.top || 0) + frameY * scale),
    };
  }

  function getFrameElementAtPoint(x: number, y: number, frameDoc: Document) {
    const hit = frameDoc.elementFromPoint(x, y);
    return isElementNode(hit) ? hit : null;
  }

  function isTextNode(node: Node | null): node is Text {
    return Boolean(node && node.nodeType === Node.TEXT_NODE);
  }

  function isElementNode(value: unknown): value is Element {
    return Boolean(
      value &&
        typeof value === "object" &&
        "nodeType" in value &&
        (value as Node).nodeType === Node.ELEMENT_NODE,
    );
  }

  function isDomEventLike(value: unknown): value is Event {
    return Boolean(
      value &&
        typeof value === "object" &&
        "target" in value &&
        "preventDefault" in value &&
        typeof (value as Event).preventDefault === "function",
    );
  }

  function asMouseLikeEvent(event: Event) {
    return typeof (event as MouseEvent).clientX === "number" &&
      typeof (event as MouseEvent).clientY === "number"
      ? (event as MouseEvent)
      : null;
  }

  function asTouchLikeEvent(event: Event) {
    return "touches" in event && "changedTouches" in event ? (event as TouchEvent) : null;
  }

  function applyPersistentBottomBar(frameDoc: Document) {
    resetPinnedBottomBar(frameDoc);
    const candidate = findBottomBarCandidate(frameDoc);
    if (!candidate || !frameDoc.head) {
      return;
    }

    const styleNode = frameDoc.createElement("style");
    styleNode.id = PINNED_BOTTOM_STYLE_ID;
    styleNode.textContent = `
[${PINNED_BOTTOM_ATTR}="1"] {
  position: fixed !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  width: ${CANVAS_SIZE.width}px !important;
  min-width: ${CANVAS_SIZE.width}px !important;
  max-width: ${CANVAS_SIZE.width}px !important;
  z-index: 2147483000 !important;
  margin: 0 !important;
  transform: none !important;
  box-sizing: border-box !important;
  pointer-events: auto !important;
}
`;
    frameDoc.head.appendChild(styleNode);
    candidate.setAttribute(PINNED_BOTTOM_ATTR, "1");
  }

  function resetPinnedBottomBar(frameDoc: Document) {
    frameDoc.getElementById(PINNED_BOTTOM_STYLE_ID)?.remove();
    for (const node of Array.from(frameDoc.querySelectorAll(`[${PINNED_BOTTOM_ATTR}="1"]`))) {
      node.removeAttribute(PINNED_BOTTOM_ATTR);
      for (const key of [
        "position",
        "left",
        "right",
        "bottom",
        "width",
        "min-width",
        "max-width",
        "z-index",
        "margin",
        "transform",
        "box-sizing",
        "pointer-events",
      ]) {
        (node as HTMLElement).style.removeProperty(key);
      }
    }
  }

  function findBottomBarCandidate(frameDoc: Document) {
    const frameWindow = frameDoc.defaultView;
    if (!frameWindow || !frameDoc.body) {
      return null;
    }

    const candidateSet = new Set<Element>();
    for (const selector of BOTTOM_BAR_SELECTORS) {
      try {
        for (const node of Array.from(frameDoc.querySelectorAll(selector))) {
          if (node instanceof frameWindow.Element) {
            candidateSet.add(node);
          }
        }
      } catch {
        // ignore selector mismatch
      }
    }

    for (const node of Array.from(frameDoc.body.querySelectorAll("div, section, footer, nav, ul, aside"))) {
      const text = normalizeBottomBarText((node as HTMLElement).innerText || node.textContent || "");
      if (text && BOTTOM_BAR_KEYWORDS.some((keyword) => text.includes(keyword))) {
        candidateSet.add(node);
      }
    }

    let bestNode: Element | null = null;
    let bestScore = -Infinity;
    for (const node of candidateSet) {
      const score = scoreBottomBarCandidate(node, frameDoc);
      if (score > bestScore) {
        bestScore = score;
        bestNode = node;
      }
    }

    return bestScore >= 120 ? bestNode : null;
  }

  function scoreBottomBarCandidate(element: Element, frameDoc: Document) {
    if (!frameDoc.body?.contains(element) || !frameDoc.defaultView) {
      return -Infinity;
    }

    const computed = frameDoc.defaultView.getComputedStyle(element);
    if (computed.display === "none" || computed.visibility === "hidden" || Number(computed.opacity) === 0) {
      return -Infinity;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width < 180 || rect.height < 28 || rect.height > 280) {
      return -Infinity;
    }

    const identity = `${element.id || ""} ${element.className || ""}`.toLowerCase();
    if (identity.includes("tb-navigation")) {
      return -Infinity;
    }

    const text = normalizeBottomBarText(
      (element as HTMLElement).innerText || element.textContent || "",
    );
    const keywordHits = BOTTOM_BAR_KEYWORDS.reduce(
      (count, keyword) => (text.includes(keyword) ? count + 1 : count),
      0,
    );
    const actionCount = countBottomBarActions(element);

    if (actionCount < 2 && keywordHits < 2) {
      return -Infinity;
    }

    const documentHeight = Math.max(
      frameDoc.body.scrollHeight,
      frameDoc.documentElement?.scrollHeight || 0,
    );
    const elementBottom = getElementDocumentTop(element as HTMLElement) + (element as HTMLElement).offsetHeight;
    const distanceFromBottom = Math.max(0, documentHeight - elementBottom);

    let score = 0;
    if (keywordHits > 0) {
      score += 220 + keywordHits * 28;
    }
    if (actionCount >= 2 && actionCount <= 6) {
      score += 90;
    } else if (actionCount > 6) {
      score += 40;
    }
    if (distanceFromBottom < 220) {
      score += 150;
    } else if (distanceFromBottom < 420) {
      score += 90;
    } else if (distanceFromBottom < 700) {
      score += 30;
    } else {
      score -= 80;
    }
    if (rect.width >= CANVAS_SIZE.width * 0.9) {
      score += 60;
    }
    if (/\b(order|trade|operation|footer|bottom)\b/.test(identity)) {
      score += 45;
    }
    if (/navigation|navibar/.test(identity)) {
      score -= 90;
    }
    if (text.length > 240) {
      score -= 70;
    }
    return score;
  }

  function countBottomBarActions(element: Element) {
    return element.querySelectorAll(
      [
        "button",
        "a",
        "[role='button']",
        "input[type='button']",
        "input[type='submit']",
        "[class*='btn']",
        "[class*='button']",
        "[class*='action']",
      ].join(","),
    ).length;
  }

  function getElementDocumentTop(element: HTMLElement) {
    let top = 0;
    let current: HTMLElement | null = element;
    while (current) {
      top += current.offsetTop || 0;
      current = current.offsetParent as HTMLElement | null;
    }
    return top;
  }

  function normalizeBottomBarText(text: string) {
    return text.replace(/\s+/g, " ").trim();
  }

  return (
    <div className={styles.previewPanel}>
      <div ref={canvasStageRef} className={styles.canvasStage}>
        <div ref={canvasScaleWrapRef} className={styles.canvasScaleWrap}>
          <div className={styles.canvasShell}>
            <iframe
              ref={iframeRef}
              className={styles.previewFrame}
              sandbox="allow-same-origin"
              title="MHT 预览"
            />
            <textarea
              ref={inlineEditorRef}
              className={styles.inlineEditor}
              rows={1}
              onBlur={() => closeInlineTextEditor(true)}
              onInput={handleInlineEditorInput}
              onKeyDown={handleInlineEditorKeyDown}
            />
            <input
              ref={directImageInputRef}
              accept="image/*"
              hidden
              type="file"
              onChange={handleDirectImageInputChange}
            />
          </div>
        </div>
      </div>

      <div ref={menuRef} className={styles.imageContextMenu} hidden>
        <button type="button" onClick={handleSaveImageMenuClick}>
          保存图片
        </button>
      </div>
    </div>
  );
}
