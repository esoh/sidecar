const contexts = { n: 'normal', v: 'visual', i: 'insert', o: 'operatorPending' };

export function parseVimMappings(text: string) {
  const mappings: Array<{ lhs: string; rhs: string; contexts: string[]; recursive: boolean }> = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('"')) return;
    const match = /^:?([nvio]?)(noremap|map)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match || /^<(buffer|silent|expr|unique|script|nowait)>$/i.test(match[3]) || match[3].startsWith(':') && match[3] !== ':') {
      errors.push(`Line ${index + 1}: expected a key mapping such as nnoremap j gj.`);
      return;
    }
    const [, mode, command, lhs, rhs] = match;
    mappings.push({
      lhs, rhs, recursive: command === 'map',
      contexts: mode ? [contexts[mode as keyof typeof contexts]] : [contexts.n, contexts.v, contexts.o],
    });
  });
  return { mappings, errors };
}
