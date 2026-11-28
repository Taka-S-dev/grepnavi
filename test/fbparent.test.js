const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FB_DRIVES, fbParentPath } = require('../static/js/utils.js');

test('fbParentPath - 1 つ上のフォルダへ', () => {
  assert.equal(fbParentPath('C:/Users/a/work'), 'C:/Users/a');
  assert.equal(fbParentPath('C:\\Users\\a'), 'C:/Users');
  assert.equal(fbParentPath('C:/Users'), 'C:/');
});

test('fbParentPath - ドライブのルートからは PC の段へ上がる', () => {
  assert.equal(fbParentPath('C:/'), FB_DRIVES);
  assert.equal(fbParentPath('e:'), FB_DRIVES);
});

test('fbParentPath - PC の段と / からは上がれない', () => {
  assert.equal(fbParentPath(FB_DRIVES), '');
  assert.equal(fbParentPath('/'), '');
});

test('fbParentPath - / の直下からは / へ上がれる', () => {
  assert.equal(fbParentPath('/home'), '/');
  assert.equal(fbParentPath('/home/a'), '/home');
});
