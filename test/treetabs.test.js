const { test } = require('node:test');
const assert = require('node:assert/strict');
const { treeTabBadges } = require('../static/js/utils.js');

const trees = (a, b) => [{ id: 'A', name: 'a', node_count: a }, { id: 'B', name: 'b', node_count: b }];

test('treeTabBadges - 初回は印を出さず件数を覚えるだけ', () => {
  const r = treeTabBadges(null, trees(3, 5), 'A');
  assert.deepEqual(r.badges, {});
  assert.deepEqual(r.seen, { A: 3, B: 5 });
});

test('treeTabBadges - 見ていないタブに増えた分だけ印が出て、見ているタブには出ない', () => {
  let r = treeTabBadges({ A: 3, B: 5 }, trees(4, 7), 'A');
  assert.deepEqual(r.badges, { B: 2 });
  // 据え置いた基準から数え続けるので、さらに増えれば印も増える
  r = treeTabBadges(r.seen, trees(4, 8), 'A');
  assert.deepEqual(r.badges, { B: 3 });
});

test('treeTabBadges - タブを開くと印が消える', () => {
  const r1 = treeTabBadges({ A: 3, B: 5 }, trees(3, 7), 'A');
  assert.deepEqual(r1.badges, { B: 2 });
  const r2 = treeTabBadges(r1.seen, trees(3, 7), 'B');
  assert.deepEqual(r2.badges, {});
  assert.equal(r2.seen.B, 7);
});

test('treeTabBadges - あとから現れたタブは中身の数がそのまま印になる', () => {
  const r = treeTabBadges({ A: 3 }, trees(3, 2), 'A');
  assert.deepEqual(r.badges, { B: 2 });
});

test('treeTabBadges - 減った分は印にしない', () => {
  const r = treeTabBadges({ A: 3, B: 5 }, trees(3, 4), 'A');
  assert.deepEqual(r.badges, {});
});
