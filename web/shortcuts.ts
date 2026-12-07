// Cmd+Backslash, then c (Ctrl+Backslash elsewhere), toggles the conversations.
// HTML frames forward the same key through shortcutHelper in src/html-bridge.ts; keep the two in step.
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const shortcutPrefix = isMac ? '⌘\\' : 'Ctrl+\\';
export const conversationShortcut = { label: `${shortcutPrefix} then C` };
export const focusConversationShortcut = `${shortcutPrefix} then E`;
export const commentShortcut = `${shortcutPrefix} then N`;
export const syncScrollShortcut = `${shortcutPrefix} then S`;
export const selectionVisibilityShortcut = `${shortcutPrefix} then H`;
export const resolveThreadShortcut = `${shortcutPrefix} then R`;
export const pickerShortcut = `${shortcutPrefix} then P`;
// Ctrl/Cmd+comma opens Settings (AppMenu accepts either modifier).
export const settingsShortcut = { label: isMac ? '⌘,' : 'Ctrl+,', aria: 'Meta+, Control+,' };
export const isConversationShortcut = (event: KeyboardEvent) => event.code === 'Backslash' && !event.repeat && !event.isComposing && !event.shiftKey && !event.altKey
  && (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
// Only a Sidecar HTML frame currently in this page may forward the shortcut.
export const frameShortcut = (event: MessageEvent) => {
  const data: unknown = event.data;
  return typeof data === 'object' && data !== null && 'sidecar' in data && data.sidecar === 'html-shortcut' && 'type' in data && (data.type === 'toggle-conversations' || data.type === 'comment-selection' || data.type === 'toggle-picker')
    && !!event.source && [...document.querySelectorAll<HTMLIFrameElement>('iframe.file-preview-frame')].some(frame => frame.contentWindow === event.source) ? data.type : null;
};
