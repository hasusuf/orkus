// The tests of the flow itself. They run here, in the clone, never in a project: flow/ is laid out as a sample project
// (the flow files plus the sample project files), and the scripts take it as the project through ORKUS_PROJECT_ROOT.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const flow = path.join(path.dirname(fileURLToPath(import.meta.url)), "flow");

export default defineConfig({
  test: {
    environment: "node",
    include: ["flow/**/*.test.ts"],
    env: { ORKUS_PROJECT_ROOT: flow },
  },
});
