import { defineConfig } from "vitest/config";

export default defineConfig({
  // src/**/ files are outside tsconfig's include ("src/*"), so Lit's @property/@state decorators are not lowered for them by default
  // The same class-field semantics as tsc (target es2019, no define): a decorated Lit field without an initializer emits nothing,
  // one with an initializer is assigned in the constructor, so the @property / @state accessors on the prototype keep working
  // when a test mounts a component and lets it update.
  oxc: {
    decorator: { legacy: true },
    typescript: { removeClassFieldsWithoutInitializer: true },
    assumptions: { setPublicClassFields: true },
  },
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
        "src/util/http-url.ts",
        "src/util/part-hash.ts",
        "src/util/improv-watch.ts",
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
