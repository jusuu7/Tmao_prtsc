export type EditorTab = "text" | "image";

export type StatusTone = "info" | "success" | "error";

export interface HeaderEntry {
  name: string;
  value: string;
}

export interface MhtPart {
  id: string;
  headers: Record<string, string>;
  headerEntries: HeaderEntry[];
  contentType: string;
  contentTypeHeader: string;
  charset: string;
  contentId: string;
  contentLocation: string;
  transferEncoding: string;
  rawBytes: Uint8Array;
  text: string | null;
}

export interface ResourceIndexes {
  byPartId: Map<string, MhtPart>;
  byCid: Map<string, string>;
  byLocation: Map<string, string>;
}

export interface ParsedMht {
  headers: Record<string, string>;
  headerEntries: HeaderEntry[];
  parts: MhtPart[];
  htmlPartId: string;
  indexes: ResourceIndexes;
}

export interface TextEntry {
  key: string;
  text: string;
}

export interface ImageEntry {
  partId: string;
  title: string;
  subtitle: string;
}

export interface ImageOverride {
  mimeType: string;
  fileName: string;
  bytes: Uint8Array;
}

export interface StoredImageOverride {
  mimeType: string;
  fileName: string;
  bytes: ArrayBuffer;
}

export interface ProjectSnapshot {
  id: string;
  fileName: string;
  rawBytes: ArrayBuffer;
  textPatches: Record<string, string>;
  imageOverrides: Record<string, StoredImageOverride>;
  canvas: {
    width: number;
    height: number;
  };
  sourceFingerprint: string;
  savedAt: number;
}

export interface UiPrefs {
  toolsCollapsed: boolean;
}

export interface Point {
  x: number;
  y: number;
}

export interface ScrollSnapshot {
  left: number;
  top: number;
}
