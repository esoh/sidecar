import { parseVimMappings } from './vim-mappings.ts';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { Compartment, EditorState, Facet, Prec, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, keymap, type ViewUpdate } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { yaml } from '@codemirror/lang-yaml';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { HighlightStyle, LanguageDescription, LanguageSupport, StreamLanguage, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { CodeMirror, Vim, getCM, vim } from '@replit/codemirror-vim';

/** What Vim's `:w` runs in this editor. */
export const vimWrite = Facet.define<() => void>();
Vim.defineEx('write', 'w', cm => { for (const write of (cm.cm6 as EditorView).state.facet(vimWrite)) write(); });
// Keep Vim's motion and text-object handling when yanking to the system clipboard.
Vim.map('\\y', '"+y', 'normal');
Vim.map('\\y', '"+y', 'visual');
// The library maps Enter in Normal mode only; as a motion it also works after d, c, y and in Visual mode.
Vim.mapCommand('<CR>', 'motion', 'moveByLines', { forward: true, toFirstChar: true, linewise: true }, {});
// A gj or gk goal past a shorter row's end lands on the wrap point, which draws at the start of the next row:
// gj skips a row to column 0 and gk stays put. Step back onto the last character of the row moved to.
const findPosV = CodeMirror.prototype.findPosV;
CodeMirror.prototype.findPosV = function (start, amount, unit, goalColumn) {
  const pos = findPosV.call(this, start, amount, unit, goalColumn);
  if (unit !== 'line' || Math.abs(amount) !== 1 || pos.hitSide) return pos;
  const offset = this.indexFromPos(pos), from = this.cm6.coordsAtPos(this.indexFromPos(start), 1);
  const before = this.cm6.coordsAtPos(offset, -1), after = this.cm6.coordsAtPos(offset, 1);
  if (!from || !before || !after || Math.abs(before.top - after.top) < 1) return pos;
  const tooFar = amount > 0 ? before.top > from.top + 1 : after.top > from.top - 1;
  return tooFar ? this.posFromIndex(offset - 1) : pos;
};
// Tab indents only while typing; in Vim's other modes it leaves the editor, as Escape then Tab does without Vim.
const isVimCommand = (view: EditorView) => { const cm = getCM(view); return !!cm && !cm.state.vim?.insertMode; };
const tab = { ...indentWithTab, run: (view: EditorView) => !isVimCommand(view) && indentWithTab.run!(view), shift: (view: EditorView) => !isVimCommand(view) && indentWithTab.shift!(view) };

const markdownStyle = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--source-heading, var(--primary))', fontWeight: '600' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: [tags.link, tags.url], color: 'var(--source-link, var(--primary))' },
  { tag: [tags.monospace, tags.quote], color: 'var(--source-markup, var(--muted-foreground))' },
  { tag: [tags.processingInstruction, tags.contentSeparator], color: 'var(--source-markup, var(--muted-foreground))' },
  // Code inside fences, in Sidecar's code tokens (defined in app.css).
  { tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.controlKeyword], color: 'var(--source-keyword, var(--code-keyword))' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: 'var(--source-string, var(--code-string))' },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--source-number, var(--code-number))' },
  { tag: [tags.comment, tags.docComment], color: 'var(--source-comment, var(--code-comment))', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.propertyName, tags.attributeName], color: 'var(--source-function, var(--code-function))' },
  { tag: [tags.typeName, tags.className, tags.tagName, tags.namespace], color: 'var(--source-type, var(--code-type))' },
  { tag: [tags.definition(tags.variableName), tags.labelName], color: 'var(--source-definition, var(--source-text, var(--foreground)))' },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: 'var(--source-punctuation, var(--code-punctuation))' },
  { tag: tags.invalid, color: 'var(--source-invalid, var(--code-invalid))' },
]);

const fence = (name: string, alias: string[], support: LanguageSupport) => LanguageDescription.of({ name, alias, support });
const codeLanguages = [
  fence('javascript', ['js', 'jsx', 'mjs', 'cjs'], javascript({ jsx: true })),
  fence('typescript', ['ts', 'tsx', 'mts', 'cts'], javascript({ jsx: true, typescript: true })),
  fence('json', ['jsonc', 'json5'], json()),
  fence('python', ['py'], python()),
  fence('yaml', ['yml'], yaml()),
  fence('css', [], css()),
  fence('html', ['htm'], html()),
  fence('shell', ['sh', 'bash', 'zsh', 'console'], new LanguageSupport(StreamLanguage.define(shell))),
];

// A focusable command surface keeps macOS text entry specific to Insert and Replace.
const vimInput = new Compartment();
const vimExtensions = () => [
  // Above every keymap: Markdown's and the default Enter and Backspace would otherwise act in Normal mode.
  Prec.highest(vim({ status: true })),
  drawSelection(),
  EditorView.contentAttributes.of({ tabindex: '0' }),
  vimInput.of(Prec.highest(EditorView.editable.of(false))),
];

/** One CodeMirror view per mount: Markdown source, history, wrapped lines, no gutter. */
export function SourceEditor({ initial, extensions, isVim, vimMappings, onChange, viewRef }: {
  initial: string; extensions: Extension[]; isVim: boolean; vimMappings: string;
  onChange: (update: ViewUpdate) => void;
  viewRef: MutableRefObject<EditorView | null>;
}) {
  const host = useRef<HTMLDivElement>(null), change = useRef(onChange), vimMode = useRef(new Compartment());
  change.current = onChange;
  useEffect(() => {
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({ doc: initial, extensions: [
        // Vim's keys go first so they win over the default keymap.
        vimMode.current.of(isVim ? vimExtensions() : []),
        history(), keymap.of([tab, ...defaultKeymap, ...historyKeymap]), markdown({ codeLanguages }), syntaxHighlighting(markdownStyle), EditorView.lineWrapping,
        EditorView.updateListener.of(update => { if (update.docChanged) change.current(update); }),
        ...extensions,
      ] }),
    });
    viewRef.current = view;
    return () => { view.destroy(); if (viewRef.current === view) viewRef.current = null; };
  }, []);
  // Toggled in place: the text and its undo history stay.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (!!getCM(view) !== isVim) view.dispatch({ effects: vimMode.current.reconfigure(isVim ? vimExtensions() : []) });
    const cm = getCM(view);
    if (!cm || !isVim) return;
    const setInput = ({ mode }: { mode: string }) => {
      const editable = mode === 'insert' || mode === 'replace';
      if (view.state.facet(EditorView.editable) !== editable)
        view.dispatch({ effects: vimInput.reconfigure(Prec.highest(EditorView.editable.of(editable))) });
    };
    // A click resets the column j and k aim for, but the library keeps gj and gk's screen column: forget the last motion too.
    const clicked = () => { if (!cm.curOp?.isVimOp && cm.state.vim) cm.state.vim.lastMotion = null; };
    cm.on('vim-mode-change', setInput);
    cm.on('cursorActivity', clicked);
    return () => { cm.off('vim-mode-change', setInput); cm.off('cursorActivity', clicked); };
  }, [isVim]);
  useEffect(() => {
    if (!isVim) return;
    const { mappings } = parseVimMappings(vimMappings);
    const cleanup: Array<() => void> = [];
    for (const mapping of mappings) {
      for (const context of mapping.contexts) {
        (mapping.recursive ? Vim.map : Vim.noremap)(mapping.lhs, mapping.rhs, context);
        cleanup.push(() => Vim.unmap(mapping.lhs, context));
      }
    }
    return () => cleanup.forEach(remove => remove());
  }, [isVim, vimMappings]);
  return <div className="source-editor" ref={host} />;
}
