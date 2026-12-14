import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, writeFile, link, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DomainError, isObject } from './store.ts';
import { bodyOf, json } from './viewer-http.ts';

type Colors = Record<string, string>;
export type ViewerSettings = { editorThemes: { themes: { name: string; colors: Colors }[]; colors: Colors; active: string }; vimMode: boolean; vimMappings: string };

const invalid = () => new DomainError('Invalid viewer settings');
function colors(value: unknown): Colors {
  if (!isObject(value)) throw invalid();
  const result: Colors = {};
  for (const [key, color] of Object.entries(value)) {
    if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) throw invalid();
    result[key] = color;
  }
  return result;
}
// Trust boundary: keep only validated fields.
export function parseViewerSettings(value: unknown): ViewerSettings {
  if (!isObject(value) || !isObject(value.editorThemes) || typeof value.vimMode !== 'boolean' || typeof value.vimMappings !== 'string' || Buffer.byteLength(value.vimMappings) > 16 * 1024) throw invalid();
  const { themes, active } = value.editorThemes;
  if (!Array.isArray(themes) || typeof active !== 'string') throw invalid();
  const settings: ViewerSettings = {
    editorThemes: {
      themes: themes.map(theme => {
        if (!isObject(theme) || typeof theme.name !== 'string' || theme.name.length > 60) throw invalid();
        return { name: theme.name, colors: colors(theme.colors) };
      }),
      colors: colors(value.editorThemes.colors), active,
    },
    vimMode: value.vimMode, vimMappings: value.vimMappings,
  };
  if (Buffer.byteLength(JSON.stringify(settings)) > 128 * 1024) throw new DomainError('Viewer settings exceed 128 KiB', 413);
  return settings;
}
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const exists = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'EEXIST';

// Machine-wide viewer preferences shared by every authenticated browser.
export async function handleViewerSettings(stateRoot: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const file = join(stateRoot, 'viewer-settings.json');
  if (request.method === 'GET') {
    let content;
    try { content = await readFile(file, 'utf8'); }
    catch (error) { if (!missing(error)) throw error; json(response, { settings: null }); return; }
    let saved: unknown;
    try { saved = JSON.parse(content); } catch { throw new DomainError('Saved viewer settings are not valid JSON', 500); }
    json(response, { settings: parseViewerSettings(saved) }); return;
  }
  if (request.method !== 'PUT') throw new DomainError('Not found', 404);
  const body = await bodyOf(request, 256 * 1024);
  if (body.create !== undefined && typeof body.create !== 'boolean') throw invalid();
  const settings = parseViewerSettings(body.settings), temp = `${file}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(settings), { mode: 0o600 });
  try {
    if (body.create) {
      try { await link(temp, file); }
      catch (error) { if (exists(error)) throw new DomainError('Machine settings already exist', 409); throw error; }
    } else {
      try { await readFile(file); } catch (error) { if (missing(error)) throw new DomainError('Machine settings do not exist yet', 409); throw error; }
      await rename(temp, file);
    }
  } finally { await rm(temp, { force: true }); }
  json(response, { settings });
}
