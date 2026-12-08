import { defineConfig } from "vitest/config";

export default defineConfig({
  // src/**/ files are outside tsconfig's include ("src/*"), so Lit's @property/@state decorators are not lowered for them by default
  oxc: { decorator: { legacy: true } },
  test: {
    environment: "happy-dom",
    include: ["test/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: [["text", { skipFull: false }]],
      include: [
        "src/connect.ts",
        "src/util/serial.ts",
        "src/util/format-firmware-title.ts",
        "src/util/target-version.ts",
        "src/no-port-picked/index.ts",
      ],
      thresholds: {
        lines: 100,
        branches: 100,
        functions: 100,
        statements: 100,
      },
    },
  },
});
