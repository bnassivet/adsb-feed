"use client";
/**
 * CodeMirror 6 SQL editor. Cmd/Ctrl+Enter runs the selection, or the
 * statement under the cursor (`statementAt`). Completion comes from the
 * session's catalog.
 *
 * One editor per tab (the parent keys it by tab id), so the document is
 * owned here: `initialValue` is read once, edits go out through `onChange`,
 * and `replaceText` loads a saved or past query.
 */
import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { autocompletion, completionKeymap, closeBrackets } from "@codemirror/autocomplete";
import { bracketMatching, syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { sql, PostgreSQL } from "@codemirror/lang-sql";
import { tags } from "@lezer/highlight";
import { statementAt, type StatementSpan } from "@/lib/sql-workbook/statement";
import type { CompletionSchema } from "@/lib/sql-workbook/completion";

export interface SqlEditorHandle {
  /** What Run would run now: the selection, or the statement under the cursor. */
  currentStatement: () => StatementSpan | null;
  replaceText: (text: string) => void;
  focus: () => void;
}

interface Props {
  initialValue: string;
  onChange: (text: string) => void;
  onRun: (statement: StatementSpan | null) => void;
  schema?: CompletionSchema;
  ref?: Ref<SqlEditorHandle>;
}

const highlight = HighlightStyle.define([
  { tag: tags.keyword, color: "#67e8f9" },
  { tag: [tags.string, tags.special(tags.string)], color: "#fcd34d" },
  { tag: [tags.number, tags.bool, tags.null], color: "#c4b5fd" },
  { tag: tags.comment, color: "#64748b", fontStyle: "italic" },
  { tag: [tags.operator, tags.punctuation], color: "#94a3b8" },
  { tag: tags.typeName, color: "#86efac" },
]);

const theme = EditorView.theme(
  {
    "&": { color: "#e2e8f0", backgroundColor: "#0f172a", fontSize: "12px", height: "100%" },
    ".cm-content": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", caretColor: "#67e8f9" },
    ".cm-gutters": { backgroundColor: "#0f172a", color: "#475569", border: "none" },
    ".cm-activeLine": { backgroundColor: "#1e293b80" },
    ".cm-activeLineGutter": { backgroundColor: "#1e293b80" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "#155e7566" },
    ".cm-tooltip": { backgroundColor: "#1e293b", border: "1px solid #334155", color: "#e2e8f0" },
    ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "#155e75" },
    ".cm-scroller": { overflow: "auto" },
  },
  { dark: true },
);

function language(schema: CompletionSchema | undefined) {
  // PostgreSQL is the dialect closest to DuckDB's ($$ strings, :: casts).
  return sql({ dialect: PostgreSQL, schema, upperCaseKeywords: true });
}

function current(view: EditorView): StatementSpan | null {
  const { from, to } = view.state.selection.main;
  return statementAt(view.state.doc.toString(), from, to);
}

export function SqlEditor({ initialValue, onChange, onRun, schema, ref }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const languageConf = useRef(new Compartment());
  // The view is built once: its listeners reach the latest callbacks here.
  const callbacks = useRef({ onChange, onRun });
  useEffect(() => {
    callbacks.current = { onChange, onRun };
  }, [onChange, onRun]);

  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initialValue,
        extensions: [
          lineNumbers(),
          history(),
          drawSelection(),
          highlightActiveLine(),
          bracketMatching(),
          closeBrackets(),
          autocompletion(),
          languageConf.current.of(language(undefined)),
          syntaxHighlighting(highlight),
          theme,
          keymap.of([
            {
              key: "Mod-Enter",
              preventDefault: true,
              run: (v) => {
                callbacks.current.onRun(current(v));
                return true;
              },
            },
            indentWithTab,
            ...completionKeymap,
            ...historyKeymap,
            ...defaultKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) callbacks.current.onChange(update.state.doc.toString());
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // initialValue is read once: the parent remounts the editor per tab.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: languageConf.current.reconfigure(language(schema)) });
  }, [schema]);

  useImperativeHandle(
    ref,
    () => ({
      currentStatement: () => (view.current ? current(view.current) : null),
      replaceText: (text: string) => {
        const v = view.current;
        if (!v) return;
        v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, selection: { anchor: text.length } });
        v.focus();
      },
      focus: () => view.current?.focus(),
    }),
    [],
  );

  return <div ref={host} className="h-full min-h-0 overflow-hidden" data-testid="sql-editor" />;
}
