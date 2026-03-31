import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 1028,
    strictPort: true,
  },
  preview: {
    port: 1028,
    strictPort: true,
  },
});
