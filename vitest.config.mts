import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// The app's "@/" import path, so tests can load the API routes themselves.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)).replace(/\/$/, "") } },
});
