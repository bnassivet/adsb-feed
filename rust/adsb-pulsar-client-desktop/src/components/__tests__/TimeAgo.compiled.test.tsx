import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createRequire } from "node:module";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import * as compilerRuntime from "react/compiler-runtime";
import * as format from "@/lib/format";
import type { ComponentType } from "react";

// @babel/core ships without type declarations; type the one call used here.
const { transformSync: babel } = createRequire(import.meta.url)("@babel/core") as {
  transformSync: (code: string, options: object) => { code?: string | null } | null;
};

// The app is built with `reactCompiler: true`, but Vitest runs components uncompiled.
// TimeAgo once passed its plain test while the compiler memoized its text on `ms`
// alone, freezing every RxTS cell at "0s ago". This renders the compiled component.
// (TypeScript strips types rather than esbuild, which refuses to run under jsdom.)
function compileTimeAgo(): ComponentType<{ ms: number }> {
  const file = path.resolve(__dirname, "../TimeAgo.tsx");
  const tsStripped = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: "TimeAgo.tsx",
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const compiled = babel(tsStripped, {
    filename: "TimeAgo.jsx",
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["jsx"] },
    plugins: [["babel-plugin-react-compiler", {}]],
  })!.code!;
  const cjs = ts.transpileModule(compiled, {
    fileName: "TimeAgo.jsx",
    compilerOptions: { allowJs: true, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const modules: Record<string, unknown> = {
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "react/compiler-runtime": compilerRuntime,
    "@/lib/format": format,
  };
  const mod = { exports: {} as Record<string, unknown> };
  new Function("require", "module", "exports", cjs)(
    (id: string) => {
      if (!(id in modules)) throw new Error(`unexpected import ${id}`);
      return modules[id];
    },
    mod,
    mod.exports,
  );
  return mod.exports.TimeAgo as ComponentType<{ ms: number }>;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("TimeAgo under the React Compiler", () => {
  it("keeps the age moving between messages", () => {
    const CompiledTimeAgo = compileTimeAgo();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
    render(<CompiledTimeAgo ms={Date.now() - 5_000} />);
    expect(screen.getByText("5s ago")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByText("8s ago")).toBeInTheDocument();
  });
});
