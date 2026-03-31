import { describe, expect, it } from "vitest";

import {
  buildExportMhtText,
  parseMht,
  resolveResourcePartId,
  rewriteCssUrls,
  sha256Hex,
} from "./core";

function toBytes(text: string) {
  return new TextEncoder().encode(text);
}

function createSampleMht() {
  return [
    "From: <Saved by Tests>",
    "Subject: Sample",
    "MIME-Version: 1.0",
    'Content-Type: multipart/related; type="text/html"; boundary="----boundary"',
    "",
    "------boundary",
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "Content-Location: https://example.test/index.html",
    "",
    "<html><body><p>Hello=20World</p><img src=\"cid:image1\"></body></html>",
    "------boundary",
    "Content-Type: image/png",
    "Content-Transfer-Encoding: base64",
    "Content-ID: <image1>",
    "Content-Location: hero.png",
    "",
    "aGVsbG8=",
    "------boundary--",
    "",
  ].join("\r\n");
}

describe("mht core", () => {
  it("parses multipart MHT and decodes quoted printable html", () => {
    const parsed = parseMht(toBytes(createSampleMht()));

    expect(parsed.parts).toHaveLength(2);
    expect(parsed.htmlPartId).toBe("part-1");
    expect(parsed.indexes.byPartId.get(parsed.htmlPartId)?.text).toContain("Hello World");
  });

  it("resolves cid and content-location resource references", () => {
    const parsed = parseMht(toBytes(createSampleMht()));

    expect(resolveResourcePartId("cid:image1", parsed.indexes)).toBe("part-2");
    expect(resolveResourcePartId("hero.png", parsed.indexes)).toBe("part-2");
  });

  it("rewrites css urls through a resolver", () => {
    const rewritten = rewriteCssUrls(
      '.hero { background-image: url("hero.png"); }',
      (reference) => (reference === "hero.png" ? "blob:hero" : null),
    );

    expect(rewritten).toContain('url("blob:hero")');
  });

  it("builds export output with patched text and image overrides", () => {
    const parsed = parseMht(toBytes(createSampleMht()));
    const output = buildExportMhtText({
      parsedMht: parsed,
      textPatches: {
        "/html[1]/body[1]/p[1]/text()[1]": "Patched Text",
      },
      imageOverrides: {
        "part-2": {
          mimeType: "image/png",
          fileName: "override.png",
          bytes: new Uint8Array([1, 2, 3]),
        },
      },
    });
    const reparsed = parseMht(toBytes(output));

    expect(reparsed.indexes.byPartId.get(reparsed.htmlPartId)?.text).toContain("Patched Text");
    expect(output).toContain("AQID");
  });

  it("returns a stable sha256 hash", async () => {
    const hash = await sha256Hex(toBytes("abc").buffer);
    expect(hash).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});
