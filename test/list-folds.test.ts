import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMarkdownToBlocks } from '@plannotator/ui/utils/parser';
import { groupListItems, canFoldList } from '../web/list-folds.ts';

const items = (source: string) => parseMarkdownToBlocks(source).filter(block => block.type === 'list-item');

test('list groups retain nested levels, mixed numbering, task items and peer boundaries', () => {
  const blocks = items('3. Parent\n  - Child\n      1. Deep\n      9. Next deep\n  - [x] Task\n4. Peer\n  - Its child\n- Last');
  const groups = groupListItems(blocks, 'section');
  assert.deepEqual(groups.map(g => [g.block.content, g.orderedIndex]), [['Parent', 3], ['Peer', 4], ['Last', null]]);
  assert.deepEqual(groups[0].children.map(g => g.block.content), ['Child', 'Task']);
  assert.deepEqual(groups[0].children[0].children.map(g => [g.block.content, g.orderedIndex]), [['Deep', 1], ['Next deep', 2]]);
  assert.equal(groups[0].children[1].block.checked, true);
  assert.equal(groups[1].children[0].block.content, 'Its child');
  assert.equal(groups[0].block, blocks[0]);
});

test('list fold identities survive changes above and below their parent, not a renamed parent', () => {
  const source = '- Parent\n  - Child\n- Peer';
  const original = groupListItems(items(source), 'section');
  const after = groupListItems(items('Intro\n\n- Added\n' + source.replace('Child', 'Revised child')), 'section');
  assert.equal(original[0].key, after[1].key);
  const renamed = groupListItems(items(source.replace('Parent', 'Renamed')), 'section');
  assert.notEqual(original[0].key, renamed[0].key);
  assert.notEqual(original[0].children[0].key, renamed[0].children[0].key);
});

test('duplicate labels have separate identities within and across parents and contexts', () => {
  const source = '- Parent\n  - Same\n    - X\n  - Same\n    - Y\n- Other\n  - Same\n    - Z\n- Parent\n  - Same';
  const groups = groupListItems(items(source), 'section');
  assert.notEqual(groups[0].key, groups[2].key);
  assert.notEqual(groups[0].children[0].key, groups[0].children[1].key);
  assert.notEqual(groups[0].children[0].key, groups[1].children[0].key);
  assert.notEqual(groups[0].key, groupListItems(items(source), 'other section')[0].key);
});

test('continuation text remains with its parent and a run starting indented is still rooted', () => {
  const groups = groupListItems(items('  - Parent\n    continued text\n    - Child\n  - Peer'), 'section');
  assert.equal(groups.length, 2);
  assert.equal(groups[0].block.content, 'Parent\ncontinued text');
  assert.equal(groups[0].children[0].block.content, 'Child');
  assert.equal(groups[1].block.content, 'Peer');
});


test('separate runs share occurrence counts without colliding under one heading', () => {
  const counts = new Map<string, number>();
  const first = groupListItems(items('- Same\n  - First'), 'section', counts);
  const second = groupListItems(items('- Same\n  - Second'), 'section', counts);
  assert.notEqual(first[0].key, second[0].key);
});


test('parent-owned continuation paragraphs cannot be hidden by a nested-list fold', () => {
  for (const [source, expected] of [
    ['- Parent\n  - Child\n\n  Parent prose.\n- Peer', false],
    ['10. Parent\n    - Child\n\n    Parent prose.\n11. Peer', false],
    ['- Parent\n  - Child\n\n    Child prose.\n- Peer', true],
    ['- Parent\n  parent prose\n  - Child\n\nOutside.', true],
  ] as const) {
    assert.equal(canFoldList(items(source)[0], source.split('\n')), expected, source);
  }
});
