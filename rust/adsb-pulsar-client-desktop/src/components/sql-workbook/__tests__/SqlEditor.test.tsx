import { describe, it, expect, vi } from "vitest";
import { createRef } from "react";
import { render, act } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { SqlEditor, type SqlEditorHandle } from "../SqlEditor";

function view(container: HTMLElement): EditorView {
  const dom = container.querySelector(".cm-editor") as HTMLElement;
  const found = EditorView.findFromDOM(dom);
  if (!found) throw new Error("no editor");
  return found;
}

describe("SqlEditor", () => {
  it("shows its text and reports edits", () => {
    const onChange = vi.fn();
    const { container } = render(<SqlEditor initialValue="SELECT 1" onChange={onChange} onRun={() => {}} />);
    const editor = view(container);
    expect(editor.state.doc.toString()).toBe("SELECT 1");
    act(() => editor.dispatch({ changes: { from: 8, insert: "0" } }));
    expect(onChange).toHaveBeenLastCalledWith("SELECT 10");
  });

  it("runs the statement under the cursor on Mod-Enter", () => {
    const onRun = vi.fn();
    const text = "SELECT 1;\nSELECT 2;";
    const { container } = render(<SqlEditor initialValue={text} onChange={() => {}} onRun={onRun} />);
    const editor = view(container);
    act(() => editor.dispatch({ selection: { anchor: text.indexOf("2") } }));
    // The keymap is bound to Mod-Enter; jsdom is not a Mac, so Mod is Ctrl.
    act(() => {
      editor.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ sql: "SELECT 2" }));
  });

  it("gives the Run button the selection, or the statement under the cursor", () => {
    const handle = createRef<SqlEditorHandle>();
    const text = "SELECT 1; SELECT 2";
    const { container } = render(
      <SqlEditor ref={handle} initialValue={text} onChange={() => {}} onRun={() => {}} />,
    );
    const editor = view(container);
    act(() => editor.dispatch({ selection: { anchor: 3 } }));
    expect(handle.current?.currentStatement()?.sql).toBe("SELECT 1");
    act(() => editor.dispatch({ selection: { anchor: text.indexOf("SELECT 2"), head: text.length } }));
    expect(handle.current?.currentStatement()?.sql).toBe("SELECT 2");
  });

  it("replaces its text when asked, as loading a saved query does", () => {
    const handle = createRef<SqlEditorHandle>();
    const onChange = vi.fn();
    const { container } = render(<SqlEditor ref={handle} initialValue="SELECT 1" onChange={onChange} onRun={() => {}} />);
    act(() => handle.current?.replaceText("SELECT 42"));
    expect(view(container).state.doc.toString()).toBe("SELECT 42");
    expect(onChange).toHaveBeenLastCalledWith("SELECT 42");
  });
});
