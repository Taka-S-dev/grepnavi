// タブを名前で指す解決のテスト。
// 依存: tsc で dist/ を生成済みであること (npm run build)
import { test } from "node:test";
import assert from "node:assert/strict";

import { resolveTreeId } from "../dist/helpers.js";

const TABS = [
  { id: "t1", name: "ツリー1" },
  { id: "t2", name: "TLS handshake" },
];

test("resolveTreeId - 名前の完全一致が最優先", () => {
  assert.equal(resolveTreeId(TABS, "TLS handshake"), "t2");
});

test("resolveTreeId - 大文字小文字だけ違う名前は同じタブ", () => {
  assert.equal(resolveTreeId(TABS, "tls HANDSHAKE"), "t2");
});

test("resolveTreeId - 名前に無ければ id として探す", () => {
  assert.equal(resolveTreeId(TABS, "t1"), "t1");
});

test("resolveTreeId - どれにも当たらなければ undefined", () => {
  assert.equal(resolveTreeId(TABS, "nothing"), undefined);
  assert.equal(resolveTreeId([], "t1"), undefined);
});
