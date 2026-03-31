import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import App from "./App";

const hookState = {
  activeTab: "text" as const,
  fileMeta: "demo.mht | SHA-256 abcdef123456...",
  fileName: "demo.mht",
  hasProject: true,
  imageEntries: [{ partId: "part-2", title: "hero.png", subtitle: "hero.png" }],
  imageOverrides: {},
  importFile: vi.fn(),
  exportProject: vi.fn(),
  parsedMht: {} as never,
  rawBytes: new Uint8Array([1, 2, 3]),
  resetProject: vi.fn(),
  restoreSnapshot: vi.fn(),
  searchQuery: "alpha",
  selectedImagePartId: "",
  selectedTextKey: "x-1",
  setActiveImagePartId: vi.fn(),
  setActiveTextKey: vi.fn(),
  setPreviewTextEntries: vi.fn(),
  setSearch: vi.fn(),
  setStatusMessage: vi.fn(),
  sourceFingerprint: "abcdef1234567890",
  status: { message: "已自动保存", tone: "success" as const },
  switchTab: vi.fn(),
  textEntries: [
    { key: "x-1", text: "alpha text" },
    { key: "x-2", text: "beta text" },
  ],
  textPatches: {},
  toggleToolsCollapsed: vi.fn(),
  toolsCollapsed: true,
  applyImageOverride: vi.fn(),
  applyTextEdit: vi.fn(),
  resetImageOverride: vi.fn(),
};

vi.mock("./hooks/useMhtEditor", () => ({
  useMhtEditor: () => hookState,
}));

vi.mock("./components/PreviewCanvas", () => ({
  PreviewCanvas: () => <div data-testid="preview-canvas">preview</div>,
}));

describe("App", () => {
  it("shows the floating tool ball when collapsed", async () => {
    const user = userEvent.setup();
    hookState.toolsCollapsed = true;
    vi.mocked(hookState.toggleToolsCollapsed).mockClear();

    render(<App />);

    expect(screen.getByTestId("preview-canvas")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开工具" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "工具面板" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "打开工具" }));
    expect(hookState.toggleToolsCollapsed).toHaveBeenCalledWith(false);
  });

  it("renders the drawer content and handles tab and close actions", async () => {
    const user = userEvent.setup();
    hookState.toolsCollapsed = false;
    vi.mocked(hookState.toggleToolsCollapsed).mockClear();
    vi.mocked(hookState.switchTab).mockClear();

    render(<App />);

    expect(screen.getByRole("dialog", { name: "工具面板" })).toBeInTheDocument();
    expect(screen.getByText("购物截图修改器")).toBeInTheDocument();
    expect(screen.getByDisplayValue("alpha")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "定位" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "图片编辑" }));
    expect(hookState.switchTab).toHaveBeenCalledWith("image");

    await user.click(screen.getByRole("button", { name: "关闭" }));
    expect(hookState.toggleToolsCollapsed).toHaveBeenCalledWith(true);

    hookState.toolsCollapsed = true;
  });
});
