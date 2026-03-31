import type {
  HeaderEntry,
  ImageEntry,
  ImageOverride,
  MhtPart,
  ParsedMht,
  ResourceIndexes,
} from "../../types/editor";

export const CANVAS_SIZE = Object.freeze({ width: 416, height: 1072 });

export function parseMht(rawBytes: Uint8Array): ParsedMht {
  const rawText = bytesToLatin1String(rawBytes);
  const { headers, entries, bodyText } = splitHeadersAndBody(rawText);
  const contentType = headers["content-type"] || "";
  const boundary = extractBoundary(contentType);

  if (!boundary) {
    throw new Error("MHT 缺少 multipart boundary，无法解析");
  }

  const rawParts = splitMultipartBody(bodyText, boundary);
  if (rawParts.length === 0) {
    throw new Error("MHT 未找到可解析的 Part");
  }

  const parts = rawParts.map((partText, index) => parsePart(partText, index + 1));
  const htmlPart = parts.find((part) => part.contentType.startsWith("text/html")) ?? null;

  if (!htmlPart) {
    throw new Error("MHT 未包含 HTML 主体 part");
  }

  return {
    headers,
    headerEntries: entries,
    parts,
    htmlPartId: htmlPart.id,
    indexes: buildResourceIndexes(parts),
  };
}

export function collectImageEntries(parts: MhtPart[]): ImageEntry[] {
  return parts
    .filter((part) => part.contentType.startsWith("image/"))
    .map((part) => ({
      partId: part.id,
      title: buildImageTitle(part),
      subtitle: part.contentLocation || (part.contentId ? `cid:${part.contentId}` : part.id),
    }));
}

export function resolveTextNodeByXPath(doc: Document, xpath: string): Text | null {
  if (!xpath) {
    return null;
  }

  try {
    const result = doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null)
      .singleNodeValue;

    return result && result.nodeType === Node.TEXT_NODE ? (result as Text) : null;
  } catch {
    return null;
  }
}

export function buildTextNodeXPath(textNode: Text): string {
  const parent = textNode.parentNode;
  if (!parent || parent.nodeType !== Node.ELEMENT_NODE) {
    return "";
  }

  let textIndex = 0;
  for (const child of parent.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      textIndex += 1;
      if (child === textNode) {
        break;
      }
    }
  }

  return `${buildElementXPath(parent as Element)}/text()[${textIndex}]`;
}

export function buildElementXPath(element: Element): string {
  const segments: string[] = [];
  let current: Element | null = element;

  while (current && current.nodeType === Node.ELEMENT_NODE) {
    let index = 1;
    let sibling = current.previousElementSibling;

    while (sibling) {
      if (sibling.tagName === current.tagName) {
        index += 1;
      }
      sibling = sibling.previousElementSibling;
    }

    segments.push(`${current.tagName.toLowerCase()}[${index}]`);
    current = current.parentElement;
  }

  return `/${segments.reverse().join("/")}`;
}

export function isEditableTextNode(node: Text, frameWindow: Window): boolean {
  const text = (node.nodeValue || "").replace(/\s+/g, " ").trim();
  if (!text) {
    return false;
  }

  const parent = node.parentElement;
  if (!parent || parent.closest("script,style,noscript,template,textarea")) {
    return false;
  }

  let current: HTMLElement | null = parent;
  while (current) {
    const computed = frameWindow.getComputedStyle(current);
    if (computed.display === "none" || computed.visibility === "hidden") {
      return false;
    }
    current = current.parentElement;
  }

  return true;
}

export function parseHtmlDocument(htmlText: string): Document {
  return new DOMParser().parseFromString(htmlText, "text/html");
}

export function stripScriptNodes(doc: Document) {
  for (const node of doc.querySelectorAll("script")) {
    node.remove();
  }
}

export function injectCanvasLock(doc: Document) {
  const head = doc.head || doc.documentElement;
  if (!head) {
    return;
  }

  let viewportMeta = doc.querySelector("meta[name='viewport']");
  if (!viewportMeta) {
    viewportMeta = doc.createElement("meta");
    viewportMeta.setAttribute("name", "viewport");
    head.prepend(viewportMeta);
  }

  viewportMeta.setAttribute(
    "content",
    `width=${CANVAS_SIZE.width},initial-scale=1,minimum-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover`,
  );

  let lockStyle = doc.getElementById("codex-fixed-canvas-style");
  if (!lockStyle) {
    lockStyle = doc.createElement("style");
    lockStyle.id = "codex-fixed-canvas-style";
    head.appendChild(lockStyle);
  }

  lockStyle.textContent = `
html, body {
  margin: 0 !important;
  padding: 0 !important;
  width: ${CANVAS_SIZE.width}px !important;
  min-width: ${CANVAS_SIZE.width}px !important;
  max-width: ${CANVAS_SIZE.width}px !important;
  min-height: ${CANVAS_SIZE.height}px !important;
  overflow: auto !important;
}
`;
}

export function applyTextPatchesToDocument(doc: Document, textPatches: Record<string, string>) {
  for (const [xpath, value] of Object.entries(textPatches)) {
    const node = resolveTextNodeByXPath(doc, xpath);
    if (node) {
      node.nodeValue = value;
    }
  }
}

export function serializeHtmlDocument(doc: Document) {
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

export function rewriteCssUrls(
  cssText: string,
  resolver: (reference: string) => string | null,
) {
  return cssText.replace(/url\(([^)]+)\)/gi, (fullMatch, group) => {
    const rawValue = String(group).trim();
    if (!rawValue) {
      return fullMatch;
    }

    const unquoted = rawValue.replace(/^["']|["']$/g, "");
    const resolved = resolver(unquoted);
    if (!resolved) {
      return fullMatch;
    }

    return `url("${resolved}")`;
  });
}

export function resolveResourcePartId(refValue: string, indexes: ResourceIndexes) {
  if (!refValue) {
    return null;
  }

  const raw = refValue.trim().replace(/^["']|["']$/g, "");
  if (!raw || raw.startsWith("data:")) {
    return null;
  }

  if (raw.startsWith("cid:")) {
    const cidValue = normalizeContentId(raw.slice(4));
    const fromCid = indexes.byCid.get(cidValue);
    if (fromCid) {
      return fromCid;
    }

    for (const candidate of buildLocationVariants(raw)) {
      if (indexes.byLocation.has(candidate)) {
        return indexes.byLocation.get(candidate) || null;
      }
    }

    return null;
  }

  for (const candidate of buildLocationVariants(raw)) {
    if (indexes.byLocation.has(candidate)) {
      return indexes.byLocation.get(candidate) || null;
    }
  }

  return null;
}

export function buildExportMhtText({
  parsedMht,
  textPatches,
  imageOverrides,
}: {
  parsedMht: ParsedMht;
  textPatches: Record<string, string>;
  imageOverrides: Record<string, ImageOverride>;
}) {
  const htmlPart = getHtmlPart(parsedMht);
  const exportDoc = parseHtmlDocument(htmlPart.text || "");
  stripScriptNodes(exportDoc);
  injectCanvasLock(exportDoc);
  applyTextPatchesToDocument(exportDoc, textPatches);
  const exportHtmlBytes = new TextEncoder().encode(serializeHtmlDocument(exportDoc));

  const boundary = `----CodexMhtBoundary${Date.now()}${Math.random().toString(16).slice(2, 10)}`;
  const lines: string[] = [];
  const fromHeader = findHeaderValue(parsedMht.headerEntries, "from") || "<Saved by Tmao>";
  const subjectHeader = findHeaderValue(parsedMht.headerEntries, "subject") || "Edited MHT";
  const snapshotLocation = findHeaderValue(
    parsedMht.headerEntries,
    "snapshot-content-location",
  );

  lines.push(`From: ${fromHeader}`);
  if (snapshotLocation) {
    lines.push(`Snapshot-Content-Location: ${snapshotLocation}`);
  }
  lines.push(`Subject: ${subjectHeader}`);
  lines.push(`Date: ${new Date().toUTCString()}`);
  lines.push("MIME-Version: 1.0");
  lines.push("Content-Type: multipart/related;");
  lines.push('\ttype="text/html";');
  lines.push(`\tboundary="${boundary}"`);
  lines.push("");

  const orderedParts = [
    parsedMht.indexes.byPartId.get(parsedMht.htmlPartId),
    ...parsedMht.parts.filter((part) => part.id !== parsedMht.htmlPartId),
  ].filter(Boolean) as MhtPart[];

  for (const part of orderedParts) {
    let contentBytes = part.rawBytes;
    let contentType = part.contentTypeHeader || part.contentType || "application/octet-stream";

    if (part.id === parsedMht.htmlPartId) {
      contentBytes = exportHtmlBytes;
      contentType = "text/html; charset=UTF-8";
    } else if (imageOverrides[part.id]) {
      const override = imageOverrides[part.id];
      contentBytes = override.bytes;
      contentType = override.mimeType || contentType;
    }

    lines.push(`--${boundary}`);
    lines.push(`Content-Type: ${contentType}`);
    if (part.contentId) {
      lines.push(`Content-ID: <${part.contentId}>`);
    }
    lines.push("Content-Transfer-Encoding: base64");
    if (part.contentLocation) {
      lines.push(`Content-Location: ${part.contentLocation}`);
    }
    lines.push("");
    lines.push(wrapBase64(bytesToBase64(contentBytes)));
    lines.push("");
  }

  lines.push(`--${boundary}--`);
  lines.push("");

  return lines.join("\r\n");
}

export function getHtmlPart(parsedMht: ParsedMht) {
  const htmlPart = parsedMht.indexes.byPartId.get(parsedMht.htmlPartId);
  if (!htmlPart) {
    throw new Error("找不到 HTML part");
  }

  if (!htmlPart.text) {
    htmlPart.text = decodeBytesToText(htmlPart.rawBytes, htmlPart.charset || "utf-8");
  }

  return htmlPart;
}

export function getEffectivePartPayload(
  parsedMht: ParsedMht,
  imageOverrides: Record<string, ImageOverride>,
  partId: string,
) {
  const part = parsedMht.indexes.byPartId.get(partId);
  if (!part) {
    throw new Error(`Part 不存在: ${partId}`);
  }

  if (imageOverrides[partId]) {
    const override = imageOverrides[partId];
    return {
      bytes: override.bytes,
      mimeType: override.mimeType || part.contentType,
    };
  }

  return {
    bytes: part.rawBytes,
    mimeType: part.contentType,
  };
}

export function normalizeReferenceUrl(reference: string) {
  let value = reference.trim();
  if (!value) {
    return "";
  }

  const urlMatch = value.match(/^url\((.*)\)$/i);
  if (urlMatch) {
    value = urlMatch[1].trim();
  }

  return value.replace(/^["']|["']$/g, "").trim();
}

export function extractUrlsFromCssValue(value: string) {
  const urls: string[] = [];
  const pattern = /url\(([^)]+)\)/gi;

  let match = pattern.exec(value);
  while (match) {
    const normalized = normalizeReferenceUrl(match[1]);
    if (normalized) {
      urls.push(normalized);
    }
    match = pattern.exec(value);
  }

  return urls;
}

export function extensionFromMimeType(mimeType: string) {
  const value = mimeType.toLowerCase();
  if (value.includes("jpeg") || value.includes("jpg")) {
    return "jpg";
  }
  if (value.includes("png")) {
    return "png";
  }
  if (value.includes("webp")) {
    return "webp";
  }
  if (value.includes("gif")) {
    return "gif";
  }
  if (value.includes("bmp")) {
    return "bmp";
  }
  if (value.includes("svg")) {
    return "svg";
  }
  return "png";
}

export function buildSavedImageFileName(
  partId: string,
  part: MhtPart | undefined,
  mimeType: string,
  imageEntries: ImageEntry[],
) {
  const fromLocation = extractFileNameFromLocation(part?.contentLocation || "");
  const fromTitle = sanitizeFileName(
    imageEntries.find((entry) => entry.partId === partId)?.title || "",
  );
  const fallback = sanitizeFileName(partId || "image");
  let name = fromLocation || fromTitle || fallback;
  const extension = extensionFromMimeType(mimeType);

  if (extension && !/\.[a-z0-9]{2,5}$/i.test(name)) {
    name = `${name}.${extension}`;
  }

  return name;
}

export async function sha256Hex(buffer: ArrayBuffer) {
  if (!globalThis.crypto?.subtle) {
    return "n/a";
  }

  const digest = await globalThis.crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function decodeBytesToText(bytes: Uint8Array, charset?: string) {
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  if (typeof btoa !== "function") {
    throw new Error("当前环境不支持 Base64 编码");
  }

  return btoa(binary);
}

export function bytesToLatin1String(bytes: Uint8Array) {
  let output = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    output += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }

  return output;
}

export function latin1StringToBytes(text: string) {
  const bytes = new Uint8Array(text.length);

  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff;
  }

  return bytes;
}

export function ensureUint8Array(value: ArrayBuffer | ArrayBufferView | Uint8Array) {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  }

  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }

  return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
}

export function toArrayBuffer(bytes: Uint8Array) {
  return Uint8Array.from(bytes).buffer;
}

export function cloneImageOverrides(source: Record<string, ImageOverride>) {
  const output: Record<string, ImageOverride> = {};

  for (const [partId, override] of Object.entries(source)) {
    output[partId] = {
      mimeType: override.mimeType,
      fileName: override.fileName,
      bytes: ensureUint8Array(override.bytes),
    };
  }

  return output;
}

export function restoreImageOverrides(
  source: Record<string, { mimeType: string; fileName: string; bytes: ArrayBuffer }>,
) {
  const output: Record<string, ImageOverride> = {};

  for (const [partId, override] of Object.entries(source)) {
    output[partId] = {
      mimeType: override.mimeType || "application/octet-stream",
      fileName: override.fileName || "",
      bytes: ensureUint8Array(override.bytes),
    };
  }

  return output;
}

export function downloadBlob(blob: Blob, filename: string) {
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

function splitHeadersAndBody(text: string) {
  const separatorMatch = text.match(/\r?\n\r?\n/);
  if (!separatorMatch || separatorMatch.index == null) {
    throw new Error("MHT 头部结构异常");
  }

  const headerText = text.slice(0, separatorMatch.index);
  const bodyText = text.slice(separatorMatch.index + separatorMatch[0].length);
  const parsedHeaders = parseHeaders(headerText);

  return {
    headers: parsedHeaders.headers,
    entries: parsedHeaders.entries,
    bodyText,
  };
}

function parseHeaders(headerText: string) {
  const rawLines = headerText.split(/\r?\n/);
  const unfoldedLines: string[] = [];

  for (const line of rawLines) {
    if (/^[ \t]/.test(line) && unfoldedLines.length > 0) {
      unfoldedLines[unfoldedLines.length - 1] += ` ${line.trim()}`;
      continue;
    }
    unfoldedLines.push(line.trimEnd());
  }

  const headers: Record<string, string> = {};
  const entries: HeaderEntry[] = [];

  for (const line of unfoldedLines) {
    if (!line) {
      continue;
    }

    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) {
      continue;
    }

    const name = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    headers[name.toLowerCase()] = value;
    entries.push({ name, value });
  }

  return { headers, entries };
}

function extractBoundary(contentTypeHeader: string) {
  const match = contentTypeHeader.match(/boundary\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  return (match?.[1] || match?.[2] || "").trim();
}

function splitMultipartBody(bodyText: string, boundary: string) {
  const token = `--${boundary}`;
  const sections = bodyText.split(token);
  const parts: string[] = [];

  for (let index = 1; index < sections.length; index += 1) {
    let section = sections[index];
    if (section.startsWith("--")) {
      break;
    }

    section = section.replace(/^\r?\n/, "");
    section = section.replace(/\r?\n$/, "");
    if (!section.trim()) {
      continue;
    }

    parts.push(section);
  }

  return parts;
}

function parsePart(partText: string, sequence: number): MhtPart {
  const { headers, entries, bodyText } = splitHeadersAndBody(partText);
  const contentTypeHeader = headers["content-type"] || "application/octet-stream";
  const transferEncoding = normalizeTransferEncoding(headers["content-transfer-encoding"]);
  const contentTypeInfo = parseContentTypeHeader(contentTypeHeader);
  const rawBodyBytes = decodePartBody(bodyText, transferEncoding);
  const contentIdRaw = headers["content-id"] || "";
  const contentLocation = headers["content-location"] || "";

  const part: MhtPart = {
    id: `part-${sequence}`,
    headers,
    headerEntries: entries,
    contentType: contentTypeInfo.mimeType,
    contentTypeHeader,
    charset: contentTypeInfo.params.charset || "",
    contentId: normalizeContentId(contentIdRaw),
    contentLocation: contentLocation.trim(),
    transferEncoding,
    rawBytes: rawBodyBytes,
    text: null,
  };

  if (isTextMime(part.contentType)) {
    part.text = decodeBytesToText(part.rawBytes, part.charset || "utf-8");
  }

  return part;
}

function normalizeTransferEncoding(encodingHeader: string | undefined) {
  const value = (encodingHeader || "7bit").trim().toLowerCase();
  if (value === "base64") {
    return "base64";
  }
  if (value === "quoted-printable") {
    return "quoted-printable";
  }
  return "7bit";
}

function parseContentTypeHeader(headerValue: string) {
  const tokens = headerValue.split(";").map((value) => value.trim()).filter(Boolean);
  const mimeType = (tokens.shift() || "application/octet-stream").toLowerCase();
  const params: Record<string, string> = {};

  for (const token of tokens) {
    const equalsIndex = token.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }

    const name = token.slice(0, equalsIndex).trim().toLowerCase();
    let value = token.slice(equalsIndex + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    params[name] = value;
  }

  return { mimeType, params };
}

function decodePartBody(bodyText: string, transferEncoding: string) {
  if (transferEncoding === "base64") {
    return decodeBase64ToBytes(bodyText);
  }
  if (transferEncoding === "quoted-printable") {
    return decodeQuotedPrintableToBytes(bodyText);
  }
  return latin1StringToBytes(bodyText);
}

function decodeBase64ToBytes(text: string) {
  const cleanText = text.replace(/[\r\n\t ]+/g, "");
  if (!cleanText) {
    return new Uint8Array();
  }

  try {
    if (typeof atob === "function") {
      const binary = atob(cleanText);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index) & 0xff;
      }
      return bytes;
    }

    throw new Error("当前环境不支持 Base64 解码");
  } catch {
    throw new Error("Base64 内容解析失败");
  }
}

function decodeQuotedPrintableToBytes(text: string) {
  const normalized = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];

  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === "=" && index + 2 < normalized.length) {
      const hex = normalized.slice(index + 1, index + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        index += 2;
        continue;
      }
    }

    bytes.push(normalized.charCodeAt(index) & 0xff);
  }

  return new Uint8Array(bytes);
}

function buildResourceIndexes(parts: MhtPart[]): ResourceIndexes {
  const byPartId = new Map<string, MhtPart>();
  const byCid = new Map<string, string>();
  const byLocation = new Map<string, string>();

  for (const part of parts) {
    byPartId.set(part.id, part);

    if (part.contentId) {
      byCid.set(normalizeContentId(part.contentId), part.id);
    }

    if (part.contentLocation) {
      const locationValue = part.contentLocation.trim();
      if (locationValue.toLowerCase().startsWith("cid:")) {
        byCid.set(normalizeContentId(locationValue.slice(4)), part.id);
      }

      for (const variant of buildLocationVariants(part.contentLocation)) {
        byLocation.set(variant, part.id);
      }
    }
  }

  return { byPartId, byCid, byLocation };
}

function buildLocationVariants(location: string) {
  const value = location.trim();
  if (!value) {
    return [];
  }

  const variants = new Set<string>();
  variants.add(value);
  variants.add(value.replace(/&amp;/g, "&"));

  const canonical = canonicalizeLocation(value);
  if (canonical) {
    variants.add(canonical);
  }

  if (value.startsWith("http://")) {
    variants.add(`https://${value.slice(7)}`);
  }

  if (value.startsWith("https://")) {
    variants.add(`http://${value.slice(8)}`);
  }

  if (value.startsWith("//")) {
    variants.add(`https:${value}`);
    variants.add(`http:${value}`);
  }

  return Array.from(variants);
}

function canonicalizeLocation(value: string) {
  let output = value.trim();
  if (!output) {
    return "";
  }

  if (output.startsWith("//")) {
    output = `https:${output}`;
  }

  return output;
}

function normalizeContentId(contentId: string) {
  return contentId.trim().replace(/^<|>$/g, "").toLowerCase();
}

function buildImageTitle(part: MhtPart) {
  if (part.contentLocation) {
    const clean = part.contentLocation.split("?")[0];
    const chunks = clean.split("/");
    const fileName = chunks[chunks.length - 1] || clean;
    return fileName.length > 56 ? `${fileName.slice(0, 56)}...` : fileName;
  }

  if (part.contentId) {
    return `cid:${part.contentId}`;
  }

  return part.id;
}

function findHeaderValue(entries: HeaderEntry[], headerName: string) {
  return entries.find((entry) => entry.name.toLowerCase() === headerName.toLowerCase())?.value || "";
}

function wrapBase64(base64Text: string) {
  const chunks: string[] = [];

  for (let index = 0; index < base64Text.length; index += 76) {
    chunks.push(base64Text.slice(index, index + 76));
  }

  return chunks.join("\r\n");
}

function isTextMime(mimeType: string) {
  return mimeType.startsWith("text/") || mimeType.includes("json") || mimeType.includes("xml");
}

function extractFileNameFromLocation(location: string) {
  if (!location) {
    return "";
  }

  const clean = location.split("#")[0].split("?")[0];
  const tail = clean.slice(clean.lastIndexOf("/") + 1);
  return sanitizeFileName(decodeURIComponentSafe(tail));
}

function decodeURIComponentSafe(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sanitizeFileName(name: string) {
  return String(name)
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
}
