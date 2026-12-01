import { useLayoutEffect, useState } from 'react';
import { storage } from '@plannotator/ui/utils/storage';

const fields = [
  ['cursor', 'Vim block cursor', '#65b5ff'], ['caret', 'Insertion cursor', '--foreground'],
  ['bg', 'Editor background', '--editor-bg'], ['text', 'Default text', '--foreground'],
  ['selection', 'Selection', '--primary'], ['heading', 'Markdown headings', '--primary'],
  ['link', 'Markdown links', '--primary'], ['markup', 'Markdown quotes, inline code and markers', '--muted-foreground'],
  ['keyword', 'Keywords', '--code-keyword'], ['string', 'Strings and regexes', '--code-string'],
  ['number', 'Numbers and constants', '--code-number'], ['comment', 'Comments', '--code-comment'],
  ['function', 'Functions and properties', '--code-function'], ['type', 'Types and classes', '--code-type'],
  ['definition', 'Variable definitions', '--foreground'], ['punctuation', 'Operators and punctuation', '--code-punctuation'],
  ['invalid', 'Invalid syntax', '--code-invalid'],
] as const;
const presets = { Blue: '#65b5ff', Purple: '#b29cff', Green: '#6de19c', Amber: '#ffd166', White: '#f5f7fa' };
type Palette = Record<string, string>;
// Medium-contrast dark palette from github.com/morhetz/gruvbox.
const gruvbox = {
  cursor: '#ebdbb2', caret: '#ebdbb2', bg: '#282828', text: '#ebdbb2',
  selection: '#a89984', heading: '#b8bb26', link: '#83a598', markup: '#8ec07c',
  keyword: '#fb4934', string: '#b8bb26', number: '#d3869b', comment: '#928374',
  function: '#b8bb26', type: '#fabd2f', definition: '#83a598', punctuation: '#a89984', invalid: '#fb4934',
} satisfies Record<typeof fields[number][0], string>;
const key = 'sidecar-editor-themes';
function palette(value: unknown): Palette {
  return Object.fromEntries(fields.flatMap(([id]) => {
    const color = value && typeof value === 'object' && Object.getOwnPropertyDescriptor(value, id)?.value;
    return typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? [[id, color]] : [];
  }));
}
function load() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(key) || '{}'); } catch { /* Use defaults. */ }
  const themes: { name: string; colors: Palette }[] = Array.isArray(saved?.themes)
    ? saved.themes.filter((t: { name?: string }) => typeof t?.name === 'string').map((t: { name: string; colors: unknown }) => ({ name: t.name, colors: palette(t.colors) })) : [];
  const colors = palette(saved?.colors);
  if (!saved?.colors) {
    const previous = Object.entries(presets).find(([name]) => name === storage.getItem('sidecar-vim-cursor-color'));
    if (previous) colors.cursor = previous[1];
  }
  const active: unknown = saved?.active;
  return { themes, colors, active: active === '__gruvbox' ? active : themes.find(t => t.name === active)?.name ?? '' };
}
export function useEditorColors() {
  const [state, set] = useState(load);
  const [field, setField] = useState<string>('cursor'), [name, setName] = useState(state.active === '__gruvbox' ? '' : state.active);
  const [defaults] = useState(() => {
    const ctx = document.createElement('canvas').getContext('2d')!;
    const style = getComputedStyle(document.documentElement);
    return Object.fromEntries(fields.map(([id,, token]) => {
      ctx.fillStyle = token.startsWith('--') ? style.getPropertyValue(token).trim() || style.color : token;
      ctx.fillRect(0, 0, 1, 1);
      return [id, '#' + Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3), n => n.toString(16).padStart(2, '0')).join('')];
    }));
  });
  useLayoutEffect(() => {
    for (const [id] of fields) {
      const property = '--source-' + id;
      if (state.colors[id]) document.documentElement.style.setProperty(property, state.colors[id]);
      else document.documentElement.style.removeProperty(property);
    }
    // Named palettes can exceed a cookie's size; keep these in browser local storage.
    try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* Still usable for this visit. */ }
  }, [state]);
  const color = state.colors[field] || defaults[field];
  const apply = (value: string) => set({ ...state, active: '', colors: { ...state.colors, [field]: value } });
  return <fieldset className="settings-group editor-colors"><legend>Colors</legend>
    <label className="theme-row">Theme <select value={state.active || (Object.keys(state.colors).length ? '__custom' : '')} onChange={e => {
      if (e.target.value === '__gruvbox') {
        set({ ...state, active: '__gruvbox', colors: gruvbox }); setName(''); return;
      }
      const theme = state.themes.find(t => t.name === e.target.value);
      set({ ...state, active: theme?.name ?? '', colors: theme?.colors ?? {} }); setName(theme?.name ?? '');
    }}><option value="">Sidecar default</option><option value="__gruvbox">Gruvbox Dark</option><option value="__custom" disabled>Custom</option>{state.themes.map(t => <option key={t.name}>{t.name}</option>)}</select></label>
    <div className="theme-row"><label htmlFor="source-color-target">Color to edit</label><select id="source-color-target" aria-label="Color to edit" value={field} onChange={e => setField(e.target.value)}>{fields.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
    </div>
    <div className="color-workbench">
      <label className="color-launch"><i style={{ background: color }} />Choose custom color <code>{color.toUpperCase()}</code>
        <input type="color" aria-label="Custom color" value={color} onChange={e => apply(e.target.value)} />
      </label>
      <div className="color-channels">{['Red', 'Green', 'Blue'].map((channel, i) => {
        const offset = 1 + i * 2;
        const value = parseInt(color.slice(offset, offset + 2), 16);
        return <label key={channel}>{channel}<input key={field + ':' + value} aria-label={channel + ' channel'} type="number" min={0} max={255} defaultValue={value}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); } }}
          onBlur={e => {
            const n = e.currentTarget.valueAsNumber;
            if (!Number.isFinite(n)) { e.currentTarget.value = String(value); return; }
            const byte = Math.min(255, Math.max(0, Math.round(n)));
            e.currentTarget.value = String(byte);
            if (byte !== value) apply(color.slice(0, offset) + byte.toString(16).padStart(2, '0') + color.slice(offset + 2));
          }} /></label>;
      })}</div>
    <div className="vim-color-options" role="group" aria-label="Preset colors">{Object.entries(presets).map(([label, hex]) => <label key={label} title={label}>
      <input type="radio" aria-label={label} checked={color === hex} onChange={() => apply(hex)} name="editor-color-preset" /><span style={{ backgroundColor: hex }} /></label>)}</div></div>
    <div className="editor-theme-save"><input aria-label="Theme name" placeholder="Theme name" maxLength={60} value={name} onChange={e => setName(e.target.value)} />
      <button className="small-button" type="button" disabled={!name.trim() || ['__custom', '__gruvbox'].includes(name.trim())} onClick={() => set({ ...state, active: name.trim(), themes: [...state.themes.filter(t => t.name !== name.trim()), { name: name.trim(), colors: state.colors }] })}>{state.themes.some(t => t.name === name.trim()) ? 'Update theme' : 'Save theme'}</button></div>
  </fieldset>;
}
