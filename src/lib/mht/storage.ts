import { CANVAS_SIZE, ensureUint8Array, toArrayBuffer } from "./core";
import type { ImageOverride, ProjectSnapshot } from "../../types/editor";

const DB_NAME = "mht_editor_db";
const DB_STORE = "projects";
const DB_PROJECT_ID = "last-project";

export const UI_PREFS_KEY = "tmao_mht_editor_ui_prefs_v1";

export async function saveProjectSnapshot({
  fileName,
  rawBytes,
  textPatches,
  imageOverrides,
  sourceFingerprint,
}: {
  fileName: string;
  rawBytes: Uint8Array;
  textPatches: Record<string, string>;
  imageOverrides: Record<string, ImageOverride>;
  sourceFingerprint: string;
}) {
  const db = await openDatabase();
  const imageOverridesRecord: ProjectSnapshot["imageOverrides"] = {};

  for (const [partId, override] of Object.entries(imageOverrides)) {
    imageOverridesRecord[partId] = {
      mimeType: override.mimeType,
      fileName: override.fileName,
      bytes: toArrayBuffer(override.bytes),
    };
  }

  const record: ProjectSnapshot = {
    id: DB_PROJECT_ID,
    fileName,
    rawBytes: toArrayBuffer(rawBytes),
    textPatches: { ...textPatches },
    imageOverrides: imageOverridesRecord,
    canvas: { ...CANVAS_SIZE },
    sourceFingerprint,
    savedAt: Date.now(),
  };

  await dbPut(db, record);
}

export async function loadProjectSnapshot() {
  const db = await openDatabase();
  return dbGet(db, DB_PROJECT_ID);
}

export async function removeProjectSnapshot() {
  const db = await openDatabase();
  await dbDelete(db, DB_PROJECT_ID);
}

export function snapshotRawBytes(snapshot: ProjectSnapshot) {
  return ensureUint8Array(snapshot.rawBytes);
}

function openDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onerror = () => reject(new Error("IndexedDB 打开失败"));
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE, { keyPath: "id" });
      }
    };
  });
}

function dbPut(db: IDBDatabase, record: ProjectSnapshot) {
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(DB_STORE, "readwrite");
    transaction.onerror = () => reject(new Error("IndexedDB 写入失败"));
    transaction.oncomplete = () => resolve();
    transaction.objectStore(DB_STORE).put(record);
  });
}

function dbGet(db: IDBDatabase, id: string) {
  return new Promise<ProjectSnapshot | null>((resolve, reject) => {
    const transaction = db.transaction(DB_STORE, "readonly");
    transaction.onerror = () => reject(new Error("IndexedDB 读取失败"));
    const request = transaction.objectStore(DB_STORE).get(id);
    request.onerror = () => reject(new Error("IndexedDB 读取失败"));
    request.onsuccess = () => resolve((request.result as ProjectSnapshot) || null);
  });
}

function dbDelete(db: IDBDatabase, id: string) {
  return new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(DB_STORE, "readwrite");
    transaction.onerror = () => reject(new Error("IndexedDB 删除失败"));
    transaction.oncomplete = () => resolve();
    transaction.objectStore(DB_STORE).delete(id);
  });
}
