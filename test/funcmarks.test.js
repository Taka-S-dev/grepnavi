const { test } = require('node:test');
const assert = require('node:assert/strict');
const { funcMarks } = require('../static/js/utils.js');

const R = (depth, fn) => ({ depth, fn });

// 送信経路の形: ssl3_write_bytes の中の子 2 つ。1 つ目の子を開いて潜った後、
// 2 つ目の子は同じ ssl3_write_bytes に戻ってくる。兄弟だけ見ていると関数が
// 変わらないので何も出ないが、表示順では潜った先から戻ったので「戻った」と出す。
test('funcMarks - 潜った子孫から戻った兄弟には return が付く', () => {
  const rows = [
    R(0, 'SSL_write'),
    R(1, 'ssl3_write_bytes'),     // 子 1
    R(2, 'do_ssl3_write'),        // 子 1 の子孫
    R(2, 'do_ssl3_write'),
    R(1, 'ssl3_write_bytes'),     // 子 2: 戻ってきた
  ];
  assert.deepEqual(funcMarks(rows), ['enter', 'enter', 'enter', '', 'return']);
});

test('funcMarks - 同じ関数が続く行には何も付けない', () => {
  assert.deepEqual(funcMarks([R(0, 'a'), R(0, 'a'), R(0, 'a')]), ['enter', '', '']);
});

test('funcMarks - 平らな並びで前に通った関数へ戻ると return', () => {
  // a が b を呼んで、b から a に戻った並び。2 回目の a を enter にすると
  // 2 回目の呼び出しに見える
  assert.deepEqual(funcMarks([R(0, 'a'), R(0, 'b'), R(0, 'a')]), ['enter', 'enter', 'return']);
});

test('funcMarks - 子孫から戻った先が初めての関数なら enter', () => {
  assert.deepEqual(funcMarks([R(0, 'a'), R(1, 'b'), R(0, 'c')]), ['enter', 'enter', 'enter']);
});

test('funcMarks - 別の枝で通った関数は戻りとみなさない', () => {
  // 枝 1 の子孫で通った x を、枝 2 の子孫で初めて通っても、それは新しく入った関数
  const rows = [R(0, 'a'), R(1, 'x'), R(0, 'b'), R(1, 'x')];
  assert.deepEqual(funcMarks(rows), ['enter', 'enter', 'enter', 'enter']);
});

test('funcMarks - 関数の外の行は何も付けず、前後の判定も切らない', () => {
  assert.deepEqual(funcMarks([R(0, 'a'), R(0, ''), R(0, 'a')]), ['enter', '', 'return']);
});

test('funcMarks - 深い段から始まる木でも落ちない', () => {
  assert.deepEqual(funcMarks([R(2, 'a'), R(1, 'b'), R(1, 'b')]), ['enter', 'enter', '']);
});
