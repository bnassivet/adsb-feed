import { describe, it, expect } from "vitest";
import { moveActive, type NavKey } from "../grid-nav";

const k = (key: string, mods: Partial<NavKey> = {}): NavKey => ({ key, ctrlKey: false, metaKey: false, ...mods });
const at = (row: number, col: number) => ({ row, col });
// 10 rows, 4 columns, 3 rows per page.
const move = (from: { row: number; col: number } | null, key: NavKey) => moveActive(from, key, 10, 4, 3);

describe("moveActive", () => {
  it("moves one cell with the arrow keys", () => {
    expect(move(at(5, 2), k("ArrowUp"))).toEqual(at(4, 2));
    expect(move(at(5, 2), k("ArrowDown"))).toEqual(at(6, 2));
    expect(move(at(5, 2), k("ArrowLeft"))).toEqual(at(5, 1));
    expect(move(at(5, 2), k("ArrowRight"))).toEqual(at(5, 3));
  });

  it("stops at the edges", () => {
    expect(move(at(0, 0), k("ArrowUp"))).toEqual(at(0, 0));
    expect(move(at(0, 0), k("ArrowLeft"))).toEqual(at(0, 0));
    expect(move(at(9, 3), k("ArrowDown"))).toEqual(at(9, 3));
    expect(move(at(9, 3), k("ArrowRight"))).toEqual(at(9, 3));
  });

  it("moves a page with PageUp and PageDown, clamped", () => {
    expect(move(at(5, 1), k("PageDown"))).toEqual(at(8, 1));
    expect(move(at(8, 1), k("PageDown"))).toEqual(at(9, 1));
    expect(move(at(5, 1), k("PageUp"))).toEqual(at(2, 1));
    expect(move(at(1, 1), k("PageUp"))).toEqual(at(0, 1));
  });

  it("goes to the first and last column with Home and End", () => {
    expect(move(at(5, 2), k("Home"))).toEqual(at(5, 0));
    expect(move(at(5, 2), k("End"))).toEqual(at(5, 3));
  });

  it("goes to the first and last row with Ctrl/Cmd + Home/End and Cmd + arrows", () => {
    expect(move(at(5, 2), k("Home", { ctrlKey: true }))).toEqual(at(0, 2));
    expect(move(at(5, 2), k("End", { metaKey: true }))).toEqual(at(9, 2));
    expect(move(at(5, 2), k("ArrowUp", { metaKey: true }))).toEqual(at(0, 2));
    expect(move(at(5, 2), k("ArrowDown", { ctrlKey: true }))).toEqual(at(9, 2));
  });

  it("starts on the first cell when nothing is active", () => {
    expect(move(null, k("ArrowDown"))).toEqual(at(0, 0));
    expect(move(null, k("End", { ctrlKey: true }))).toEqual(at(9, 0));
  });

  it("clamps an active cell left outside a shrunken grid", () => {
    expect(move(at(20, 7), k("ArrowLeft"))).toEqual(at(9, 2));
  });

  it("ignores other keys and empty grids", () => {
    expect(move(at(5, 2), k("a"))).toBeNull();
    expect(move(at(5, 2), k("Enter"))).toBeNull();
    expect(moveActive(null, k("ArrowDown"), 0, 4, 3)).toBeNull();
    expect(moveActive(null, k("ArrowDown"), 5, 0, 3)).toBeNull();
  });
});
