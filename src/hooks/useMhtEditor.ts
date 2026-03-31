import { startTransition, useEffect, useRef, useState } from "react";

import {
  buildExportMhtText,
  cloneImageOverrides,
  collectImageEntries,
  downloadBlob,
  parseMht,
  restoreImageOverrides,
  sha256Hex,
} from "../lib/mht/core";
import {
  loadProjectSnapshot,
  removeProjectSnapshot,
  saveProjectSnapshot,
  snapshotRawBytes,
  UI_PREFS_KEY,
} from "../lib/mht/storage";
import type {
  EditorTab,
  ImageEntry,
  ImageOverride,
  ParsedMht,
  ProjectSnapshot,
  StatusTone,
  TextEntry,
  UiPrefs,
} from "../types/editor";

const DEFAULT_STATUS = "等待导入 MHT 文件";

function readUiPrefs(): UiPrefs {
  if (typeof window === "undefined") {
    return { toolsCollapsed: true };
  }

  try {
    const raw = window.localStorage.getItem(UI_PREFS_KEY);
    if (!raw) {
      return { toolsCollapsed: true };
    }

    const parsed = JSON.parse(raw) as Partial<UiPrefs>;
    return {
      toolsCollapsed: Boolean(parsed.toolsCollapsed),
    };
  } catch {
    return { toolsCollapsed: true };
  }
}

function writeUiPrefs(prefs: UiPrefs) {
  try {
    window.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore localStorage write failures
  }
}

export function useMhtEditor() {
  const [parsedMht, setParsedMht] = useState<ParsedMht | null>(null);
  const [rawBytes, setRawBytes] = useState<Uint8Array | null>(null);
  const [fileName, setFileName] = useState("");
  const [sourceFingerprint, setSourceFingerprint] = useState("");
  const [textPatches, setTextPatches] = useState<Record<string, string>>({});
  const [imageOverrides, setImageOverrides] = useState<Record<string, ImageOverride>>({});
  const [textEntries, setTextEntries] = useState<TextEntry[]>([]);
  const [imageEntries, setImageEntries] = useState<ImageEntry[]>([]);
  const [activeTab, setActiveTab] = useState<EditorTab>("text");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTextKey, setSelectedTextKey] = useState("");
  const [selectedImagePartId, setSelectedImagePartId] = useState("");
  const [toolsCollapsed, setToolsCollapsed] = useState(() => readUiPrefs().toolsCollapsed);
  const [isRestoring, setIsRestoring] = useState(false);

  const saveTimerRef = useRef<number | null>(null);
  const restoreSnapshotRef = useRef(restoreSnapshot);

  const hasProject = Boolean(parsedMht && rawBytes);

  function setStatusMessage(message: string, tone: StatusTone = "info") {
    void message;
    void tone;
  }

  function clearScheduledSave() {
    if (saveTimerRef.current != null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }

  function resetLocalState(nextStatus = DEFAULT_STATUS, tone: StatusTone = "info") {
    setParsedMht(null);
    setRawBytes(null);
    setFileName("");
    setSourceFingerprint("");
    setTextPatches({});
    setImageOverrides({});
    setTextEntries([]);
    setImageEntries([]);
    setActiveTab("text");
    setSearchQuery("");
    setSelectedTextKey("");
    setSelectedImagePartId("");
    setStatusMessage(nextStatus, tone);
  }

  async function loadProjectFromBuffer(
    arrayBuffer: ArrayBuffer,
    nextFileName: string,
    restoredState?: {
      textPatches?: Record<string, string>;
      imageOverrides?: Record<string, ImageOverride>;
    },
    statusMessage: string | null = "MHT 已加载，可开始编辑",
  ) {
    const clonedBuffer = arrayBuffer.slice(0);
    const nextRawBytes = new Uint8Array(clonedBuffer);
    const nextParsedMht = parseMht(nextRawBytes);
    const nextFingerprint = await sha256Hex(clonedBuffer.slice(0));

    setParsedMht(nextParsedMht);
    setRawBytes(nextRawBytes);
    setFileName(nextFileName);
    setSourceFingerprint(nextFingerprint);
    setTextPatches({ ...(restoredState?.textPatches || {}) });
    setImageOverrides(cloneImageOverrides(restoredState?.imageOverrides || {}));
    setTextEntries([]);
    setImageEntries(collectImageEntries(nextParsedMht.parts));
    setActiveTab("text");
    setSearchQuery("");
    setSelectedTextKey("");
    setSelectedImagePartId("");

    if (statusMessage) {
      setStatusMessage(statusMessage, "success");
    }
  }

  async function importFile(file: File) {
    try {
      setStatusMessage("正在解析 MHT...");
      const buffer = await file.arrayBuffer();
      await loadProjectFromBuffer(buffer, file.name);
    } catch (error) {
      setStatusMessage(
        `导入失败: ${error instanceof Error ? error.message : "未知错误"}`,
        "error",
      );
      throw error;
    }
  }

  async function exportProject() {
    if (!parsedMht) {
      return;
    }

    try {
      setStatusMessage("正在导出 MHT...");
      const output = buildExportMhtText({
        parsedMht,
        textPatches,
        imageOverrides,
      });
      const filename = `edited-${Date.now()}.mht`;
      downloadBlob(new Blob([output], { type: "multipart/related" }), filename);
      setStatusMessage(`导出成功: ${filename}`, "success");
    } catch (error) {
      setStatusMessage(
        `导出失败: ${error instanceof Error ? error.message : "未知错误"}`,
        "error",
      );
      throw error;
    }
  }

  async function resetProject() {
    clearScheduledSave();
    await removeProjectSnapshot();
    resetLocalState("已清空项目");
  }

  function switchTab(tab: EditorTab) {
    setActiveTab(tab);
  }

  function setSearch(query: string) {
    setSearchQuery(query);
  }

  function applyTextEdit(key: string, value: string) {
    setSelectedTextKey(key);
    setSelectedImagePartId("");
    setActiveTab("text");
    setTextPatches((current) => ({ ...current, [key]: value }));
    setTextEntries((current) => {
      const found = current.some((entry) => entry.key === key);
      if (!found) {
        return [...current, { key, text: value }];
      }

      return current.map((entry) => (entry.key === key ? { ...entry, text: value } : entry));
    });
  }

  async function applyImageOverride(partId: string, value: File | ImageOverride) {
    setSelectedImagePartId(partId);
    setSelectedTextKey("");
    setActiveTab("image");

    const override =
      value instanceof File
        ? {
            mimeType: value.type || "application/octet-stream",
            fileName: value.name,
            bytes: new Uint8Array(await value.arrayBuffer()),
          }
        : value;

    setImageOverrides((current) => ({
      ...current,
      [partId]: override,
    }));
  }

  function resetImageOverride(partId: string) {
    setSelectedImagePartId(partId);
    setSelectedTextKey("");
    setActiveTab("image");
    setImageOverrides((current) => {
      if (!current[partId]) {
        return current;
      }

      const next = { ...current };
      delete next[partId];
      return next;
    });
  }

  async function restoreSnapshot(snapshot?: ProjectSnapshot | null) {
    try {
      setIsRestoring(true);
      setStatusMessage("检测到本地缓存，正在恢复...");
      const storedSnapshot = snapshot ?? (await loadProjectSnapshot());

      if (!storedSnapshot) {
        setStatusMessage(DEFAULT_STATUS);
        return;
      }

      const nextRawBytes = snapshotRawBytes(storedSnapshot);
      const nextBuffer = nextRawBytes.buffer.slice(
        nextRawBytes.byteOffset,
        nextRawBytes.byteOffset + nextRawBytes.byteLength,
      );
      const savedFingerprint = String(storedSnapshot.sourceFingerprint || "").toLowerCase();

      if (savedFingerprint) {
      const actualFingerprint = (await sha256Hex(nextBuffer.slice(0) as ArrayBuffer)).toLowerCase();
        if (actualFingerprint !== savedFingerprint) {
          await removeProjectSnapshot();
          resetLocalState("已跳过旧缓存：来源不一致", "error");
          return;
        }
      }

      await loadProjectFromBuffer(
        nextBuffer as ArrayBuffer,
        storedSnapshot.fileName || "restored.mht",
        {
          textPatches: storedSnapshot.textPatches || {},
          imageOverrides: restoreImageOverrides(storedSnapshot.imageOverrides || {}),
        },
        null,
      );
      setStatusMessage("已恢复上次编辑状态", "success");
    } catch (error) {
      setStatusMessage(
        `自动恢复失败: ${error instanceof Error ? error.message : "未知错误"}`,
        "error",
      );
    } finally {
      setIsRestoring(false);
    }
  }

  function toggleToolsCollapsed(forceCollapsed?: boolean) {
    setToolsCollapsed((current) => {
      const next = typeof forceCollapsed === "boolean" ? forceCollapsed : !current;
      writeUiPrefs({ toolsCollapsed: next });
      return next;
    });
  }

  function setPreviewTextEntries(entries: TextEntry[]) {
    const nextEntries = entries.map((entry) => ({
      ...entry,
      text: textPatches[entry.key] ?? entry.text,
    }));

    startTransition(() => {
      setTextEntries(nextEntries);
    });
  }

  function setActiveTextKey(key: string) {
    setSelectedTextKey(key);
    setSelectedImagePartId("");
    setActiveTab("text");
  }

  function setActiveImagePartId(partId: string) {
    setSelectedImagePartId(partId);
    setSelectedTextKey("");
    setActiveTab("image");
  }

  restoreSnapshotRef.current = restoreSnapshot;

  useEffect(() => {
    void restoreSnapshotRef.current();

    return () => {
      clearScheduledSave();
    };
  }, []);

  useEffect(() => {
    if (!rawBytes || !parsedMht || isRestoring) {
      return;
    }

    clearScheduledSave();
    saveTimerRef.current = window.setTimeout(() => {
      void saveProjectSnapshot({
        fileName,
        rawBytes,
        textPatches,
        imageOverrides,
        sourceFingerprint,
      })
        .then(() => {
          setStatusMessage("已自动保存", "success");
        })
        .catch((error) => {
          setStatusMessage(
            `自动保存失败: ${error instanceof Error ? error.message : "未知错误"}`,
            "error",
          );
        });
    }, 700);

    return () => {
      clearScheduledSave();
    };
  }, [fileName, imageOverrides, isRestoring, parsedMht, rawBytes, sourceFingerprint, textPatches]);

  return {
    activeTab,
    hasProject,
    imageEntries,
    imageOverrides,
    importFile,
    exportProject,
    parsedMht,
    resetProject,
    searchQuery,
    selectedImagePartId,
    selectedTextKey,
    setActiveImagePartId,
    setActiveTextKey,
    setPreviewTextEntries,
    setSearch,
    setStatusMessage,
    switchTab,
    textEntries,
    textPatches,
    toggleToolsCollapsed,
    toolsCollapsed,
    applyImageOverride,
    applyTextEdit,
    resetImageOverride,
  };
}
