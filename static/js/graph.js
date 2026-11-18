// ===== GRAPH =====

// GraphResponse をクライアント状態に適用する共通関数
function applyGraphResponse(g) {
  // プロジェクト (JSON) が切り替わったか。file_path で判定し、別ファイルへの切替・
  // 新規JSON (file_path 空) への遷移・初回ロードを「切替」とみなす。同一プロジェクトの
  // 背景リロード (SSE)・アクティブツリー切替・undo では false のまま。この 1 つの判定で
  // ルート表示の再同期と、メモ / ブックマークのキャッシュ管理をまとめて行う。
  const curFile = g.file_path || "";
  const projectChanged = window._serverGraphFile == null || curFile !== window._serverGraphFile;
  window._serverGraphFile = curFile;

  // ディスクへの書き込みは応答の後に走るので、失敗は次の応答で初めて分かる
  if (g.save_error) st("保存に失敗しました: " + g.save_error);
  graph = g;
  if (!graph.nodes) graph.nodes = {};
  if (!graph.edges) graph.edges = [];
  graph._rootOrder = g.root_order || [];

  // ルート表示: 別の実体あるグラフ (curFile あり) に切り替わったら projectRoot とラベルを
  // 再同期し、ツリーとルート表示のズレを防ぐ。新規JSON (curFile 空) は同じコードベースの
  // 新グラフなので現在のルートを保持する。
  if (g.root_dir && (!projectRoot || (projectChanged && curFile))) {
    projectRoot = g.root_dir;
    _funcSpans.clear();
    const parts = g.root_dir.replace(/\\/g, "/").split("/");
    id("root-label").textContent = parts[parts.length - 1] || g.root_dir;
    id("root-label").title = g.root_dir;
    updateRootChip();
  }
  graph.root_dir = projectRoot || g.root_dir; // 検索ルート (表示と一致させる)

  // メモ / ブックマークの正本はサーバの GraphResponse。localStorage はそのキャッシュ。
  // プロジェクトが変わったら正本で総入れ替えする (新規JSON なら空 = 過去のメモが残らない)。
  // 同一プロジェクトの背景リロードでは、保存前の in-flight 編集を失わないようマージする。
  if (projectChanged) {
    localStorage.setItem("grepnavi-line-memos", JSON.stringify(g.line_memos || {}));
    localStorage.setItem("grepnavi-line-memo-categories", JSON.stringify(g.line_memo_categories || {}));
    localStorage.setItem("grepnavi-line-memo-sources", JSON.stringify(g.line_memo_sources || {}));
    localStorage.setItem("grepnavi-range-memos", JSON.stringify(g.range_memos || []));
    localStorage.setItem("grepnavi-bookmarks", JSON.stringify(g.bookmarks || {}));
  } else {
    if (g.line_memos) {
      const existing = getLineMemos();
      Object.assign(existing, g.line_memos);
      localStorage.setItem("grepnavi-line-memos", JSON.stringify(existing));
    }
    // line memo の category / source も同じ key 体系で並列に取り込む。
    // 旧 grepnavi (これらの map を返さない server) との互換のため optional 扱い。
    if (g.line_memo_categories && typeof getLineMemoCategories === 'function') {
      const existing = getLineMemoCategories();
      Object.assign(existing, g.line_memo_categories);
      localStorage.setItem("grepnavi-line-memo-categories", JSON.stringify(existing));
    }
    if (g.line_memo_sources && typeof getLineMemoSources === 'function') {
      const existing = getLineMemoSources();
      Object.assign(existing, g.line_memo_sources);
      localStorage.setItem("grepnavi-line-memo-sources", JSON.stringify(existing));
    }
    if (g.range_memos && Array.isArray(g.range_memos)) {
      const existing = getRangeMemos();
      const existingIds = new Set(existing.map(m => m.id));
      let changed = false;
      g.range_memos.forEach(m => {
        if (!existingIds.has(m.id)) { existing.push(m); changed = true; }
      });
      // saveRangeMemos 経由だと _scheduleMemoSave が PUT /api/graph/memos を発火し、
      // SSE "memos.updated" → loadGraph で再びここに戻る無限ループになる。
      // line_memos と同じく localStorage 直書きにする。
      if (changed) {
        localStorage.setItem('grepnavi-range-memos', JSON.stringify(existing));
      }
    }
  }
  renderTreeTabs();
  renderCurrent();
  stGraph();
  // graph 再 fetch 後に Monaco decoration を即時反映する。activateTab を待つと、
  // バックグラウンドで graph が更新された場合に decoration が古いままになる。
  // 初回 loadGraph では editor.js 未ロードのため typeof guard で守る。
  if (typeof refreshGraphDecorations === 'function')      refreshGraphDecorations();
  if (typeof refreshLineMemoDecorations === 'function')   refreshLineMemoDecorations();
  if (typeof refreshRangeMemoDecorations === 'function')  refreshRangeMemoDecorations();
  if (typeof refreshBookmarkDecorations === 'function')   refreshBookmarkDecorations();
  if (typeof refreshInsertionDecorations === 'function')  refreshInsertionDecorations();
  if (typeof updateInsertionBadge === 'function')         updateInsertionBadge();
  // プロジェクト切替時はマーク一覧パネルも更新（ノード描画後に呼ぶ）。
  if (projectChanged && typeof renderMemoList === 'function') renderMemoList();
}

async function loadGraph() {
  try {
    const r = await fetch("/api/graph");
    const g = await r.json();
    applyGraphResponse(g);
    // 保存先やノード数の表示を読み込み後の内容に合わせる。
    if (typeof updateProjectUI === "function") updateProjectUI();
    // ピン位置の点検と自動追従は描画をブロックしない。結果が来たら反映する。
    healAnchors().then((d) => {
      renderCurrent();
      if (typeof refreshGraphDecorations === "function") refreshGraphDecorations();
      if (typeof refreshLineMemoDecorations === "function") refreshLineMemoDecorations();
      if (typeof _memoListOpen !== "undefined" && _memoListOpen) renderMemoList();
      if (d?.healed?.length) st(`ピン位置を ${d.healed.length} 件自動調整しました`);
    });
  } catch (e) {}
}

// ===== 調査の説明（.json 単位の自由記述） =====

// プロジェクトメニューの「説明を編集…」から呼ばれ、PUT /api/graph/description で
// 現在の .json に説明を保存する。
async function editGraphDesc() {
  const cur = (graph && graph.description) || "";
  const v = await showInputModal("調査の説明", "この .json が何の調査か（例: TLS ハンドシェイクの追跡）", cur);
  if (v === null) return; // キャンセル
  const desc = v.trim();
  if (desc === cur.trim()) return;
  await fetch("/api/graph/description", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ description: desc }),
  }).catch(() => {});
  if (graph) graph.description = desc;
  st('説明を保存しました');
}

// ===== TREE TABS =====
let _treeTabSeen = null;
function renderTreeTabs() {
  const list = id("tree-tab-list");
  if (!list) return;
  const trees = graph.trees || [];
  const activeId = graph.active_tree_id || graph.id;
  const marks = treeTabBadges(_treeTabSeen, trees, activeId);
  _treeTabSeen = marks.seen;
  list.innerHTML = "";
  trees.forEach((t) => {
    const tab = document.createElement("div");
    tab.className = "tree-tab" + (t.id === activeId ? " active" : "");
    tab.dataset.id = t.id;

    const nameSpan = document.createElement("span");
    nameSpan.className = "tree-tab-name";
    nameSpan.textContent = t.name;
    nameSpan.title = t.node_count != null ? `${t.name}（ノード ${t.node_count} 件）` : t.name;
    tab.appendChild(nameSpan);

    // 見ていない間に増えた分。MCP は別のタブへノードを置けるので、これが無いと
    // 「追加したと言うのに画面に出ない」になる。開くと消える
    if (marks.badges[t.id]) {
      const mark = document.createElement("span");
      mark.className = "tree-tab-new";
      mark.textContent = "+" + marks.badges[t.id];
      mark.title = `見ていない間に ${marks.badges[t.id]} 件増えた`;
      tab.appendChild(mark);
    }

    // 右クリックでリネーム
    tab.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      showTreeTabCtxMenu(tab, t.id, t.name, e.clientX, e.clientY);
    };

    // 削除ボタン（複数ある場合）
    if (trees.length > 1) {
      const del = document.createElement("span");
      del.className = "tree-tab-del";
      del.textContent = "✕";
      del.title = "削除";
      del.onclick = async (e) => {
        e.stopPropagation();
        await deleteTree(t.id);
      };
      tab.appendChild(del);
    }

    // タブクリックで切り替え
    tab.onclick = () => {
      if (t.id !== activeId) switchTree(t.id);
    };

    // active 以外のタブへ node を drop すると subtree ごと移動する。
    tab.ondragover = (e) => {
      if (!dragNodeId || t.id === activeId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      tab.classList.add("drag-target");
    };
    tab.ondragleave = () => tab.classList.remove("drag-target");
    tab.ondrop = (e) => {
      tab.classList.remove("drag-target");
      if (!dragNodeId || t.id === activeId) return;
      e.preventDefault();
      e.stopPropagation();
      const movedId = dragNodeId;
      dropHandled = true;
      moveNodeToTree(movedId, t.id, t.name);
    };

    list.appendChild(tab);
  });
}

function _openNodeCtxMenuAt(x, y) {
  const menu = document.getElementById("node-ctx-menu");
  menu.style.left = x + "px";
  menu.style.top = y + "px";
  menu.classList.add("open");
  const r = menu.getBoundingClientRect();
  if (r.right > window.innerWidth) menu.style.left = (x - (r.right - window.innerWidth) - 4) + "px";
  if (r.bottom > window.innerHeight) menu.style.top = (y - r.height) + "px";
}

let _treeTabCtxTarget = null;
function showTreeTabCtxMenu(tab, treeId, currentName, x, y) {
  _treeTabCtxTarget = { tab, treeId, currentName };
  _nodeCtxTarget = null;
  _setCtxClearTreeVisible(true);
  _openNodeCtxMenuAt(x, y);
}

// 「このツリーを消去」はタブ右クリック限定の項目。ノード右クリックと同じメニューを
// 共有しているため、対象に応じて出し分ける。
function _setCtxClearTreeVisible(show) {
  const d = show ? "" : "none";
  const sep = document.getElementById("node-ctx-clear-sep");
  const item = document.getElementById("node-ctx-clear-tree");
  if (sep) sep.style.display = d;
  if (item) item.style.display = d;
}

function startTabRename(tab, treeId, currentName) {
  const nameSpan = tab.querySelector(".tree-tab-name");
  const inp = document.createElement("input");
  inp.className = "tree-tab-edit";
  inp.value = currentName;
  tab.replaceChild(inp, nameSpan);
  inp.focus();
  inp.select();
  const finish = async () => {
    const name = inp.value.trim() || currentName;
    await renameTree(treeId, name);
  };
  inp.onblur = finish;
  inp.onkeydown = (e) => {
    if (e.key === "Enter") inp.blur();
    if (e.key === "Escape") {
      inp.value = currentName;
      inp.blur();
    }
  };
}

async function switchTree(treeId) {
  const r = await fetch("/api/trees/" + treeId + "/switch", { method: "POST" });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  selNode = null;
  applyGraphResponse(d);
}

async function createTree() {
  const r = await fetch("/api/trees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "新しいツリー" }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  selNode = null;
  applyGraphResponse(d);
}

async function renameTree(treeId, name) {
  const r = await fetch("/api/trees/" + treeId, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  applyGraphResponse(d);
}

async function deleteTree(treeId) {
  if (!await showConfirm("このツリーを削除しますか？", { danger: true })) return;
  const r = await fetch("/api/trees/" + treeId, { method: "DELETE" });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  selNode = null;
  applyGraphResponse(d);
}

function renderCurrent() {
  if (viewMode === "graph") renderGraph();
  else renderTree();
  updateNodesTabBadge();
}

// アクティビティバー「ノード」タブの件数バッジを更新（renderCurrent から呼ばれる）。
function updateNodesTabBadge() {
  const badge = document.getElementById('tab-nodes-badge');
  if (!badge) return;
  const count = Object.keys(graph.nodes || {}).length;
  if (count > 0) {
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.add('visible');
  } else {
    badge.classList.remove('visible');
  }
}

// addToGraph から明示的に呼ぶ。renderCurrent に組み込まないのは、ロード時にも発火してしまうため。
function pulseNodesTab() {
  const btn = document.getElementById('tab-nodes');
  if (!btn) return;
  btn.classList.remove('pulse');
  void btn.offsetWidth;
  btn.classList.add('pulse');
  setTimeout(() => btn.classList.remove('pulse'), cssDurationMs('--anim-pulse-tab') + 100);
}

// 帯の色はハッシュではなく木の上から出た順で決める。ハッシュだと隣り合う帯が
// 似た色になることがあるが、出現順なら隣は必ず違う色になる。同じディレクトリが
// 離れて再登場したときは同じ色なので「さっきの所に戻った」と分かる。
// 折り畳みで順番が変わらないよう、畳まれた子孫も数える。
let _bandIndex = new Map();
const BAND_COLORS = 6;

// 木の外 (マーク一覧など) が同じディレクトリを同じ色で出すための引き口。
// 木に無いディレクトリは次の色を割り当てる (木の描き直しで揃い直る)。
function bandIndexFor(dir) {
  if (!_bandIndex.has(dir)) _bandIndex.set(dir, _bandIndex.size % BAND_COLORS);
  return _bandIndex.get(dir);
}

function computeBandIndex(roots) {
  const idx = new Map();
  const seen = new Set();
  function visit(n) {
    if (!n || seen.has(n.id)) return;
    seen.add(n.id);
    const d = nodeDir(n.match?.file || "", graph.root_dir);
    if (!idx.has(d)) idx.set(d, idx.size % BAND_COLORS);
    (n.children || []).forEach((cid) => visit(graph.nodes[cid]));
  }
  roots.forEach(visit);
  return idx;
}

// ===== 行メモを木に出す =====
// 行メモは編集画面の余白と一覧にしか出ず、木の流れの中のどこに関する気づきか
// が見えなかった。行メモもノードも「ファイルの位置」なので、同じ関数の中に
// あるノードへ機械的に結べる。ノードが無いメモは、コードそのものの構造
// (ディレクトリ → ファイル → 関数) で木の末尾にまとめる。保存形式は変えない。

// file(正規化) → 関数範囲の配列。null は取得中。root を切り替えたら捨てる。
const _funcSpans = new Map();
let _spanFetchPending = 0;

function _normFile(f) {
  return (f || "").replace(/\\/g, "/").toLowerCase();
}

function enclosingSpan(file, line) {
  const spans = _funcSpans.get(_normFile(file));
  if (!spans) return null;
  for (const s of spans) if (s.start_line <= line && line <= s.end_line) return s;
  return null;
}

// 未取得のファイルの関数範囲を取りに行き、揃ったら木を描き直す。
// 描画は同期のままにしたいので、初回は範囲なしで描いて、届いてから一度だけ直す。
function ensureFuncSpans(files) {
  const missing = [...new Set(files.map(_normFile))].filter((f) => f && !_funcSpans.has(f));
  if (!missing.length) return;
  missing.forEach((f) => _funcSpans.set(f, null));
  _spanFetchPending += missing.length;
  missing.forEach(async (f) => {
    let spans = [];
    try {
      const r = await fetch("/api/func-spans?file=" + encodeURIComponent(f));
      const d = await r.json();
      if (Array.isArray(d)) spans = d.filter((s) => s.start_line > 0 && s.end_line >= s.start_line);
    } catch {
      // 取れなければ関数無しの扱い。メモはファイル見出しの直下に出る
    }
    _funcSpans.set(f, spans);
    if (--_spanFetchPending === 0 && viewMode === "tree") renderTree();
  });
}

// localStorage の行メモ・範囲メモを木で扱う形に揃える。
function collectTreeMemos() {
  const out = [];
  if (typeof getLineMemos !== "function") return out;
  const memos = getLineMemos();
  const cats = getLineMemoCategories();
  const srcs = getLineMemoSources();
  for (const key of Object.keys(memos)) {
    const i = key.lastIndexOf("::");
    if (i < 0) continue;
    const line = parseInt(key.slice(i + 2), 10);
    if (!(line > 0)) continue;
    out.push({ key, file: key.slice(0, i), line, end_line: line, text: memos[key] || "", category: cats[key] || "", source: srcs[key] || "" });
  }
  if (typeof getRangeMemos === "function") {
    for (const m of getRangeMemos()) {
      if (!m || !m.file || !(m.start_line > 0)) continue;
      out.push({ key: "range:" + m.id, file: m.file, line: m.start_line, end_line: m.end_line || m.start_line, text: m.memo || "", category: m.category || "", source: m.source || "" });
    }
  }
  return out;
}

// メモを「同じファイル・同じ関数の中の、直近上のノード」へ割り当てる。
// 関数の外にあるメモや、その関数にノードが無いメモは loose に落とす。
// spanOf(file, line) は関数範囲か null。純関数にしてテストする。
function assignTreeMemos(memos, nodes, spanOf) {
  const byNode = new Map();
  const loose = [];
  const nodesByFile = new Map();
  for (const n of nodes) {
    const f = _normFile(n.file);
    if (!nodesByFile.has(f)) nodesByFile.set(f, []);
    nodesByFile.get(f).push(n);
  }
  for (const m of memos) {
    const span = spanOf(m.file, m.line);
    const cands = span
      ? (nodesByFile.get(_normFile(m.file)) || []).filter((n) => {
          const s = spanOf(n.file, n.line);
          return s && s.start_line === span.start_line;
        })
      : [];
    if (!cands.length) { loose.push(m); continue; }
    // 直近上のノード。メモが関数内のどのノードより上なら、いちばん上のノード
    const above = cands.filter((n) => n.line <= m.line);
    const pick = above.length
      ? above.reduce((a, b) => (b.line > a.line ? b : a))
      : cands.reduce((a, b) => (b.line < a.line ? b : a));
    if (!byNode.has(pick.id)) byNode.set(pick.id, []);
    byNode.get(pick.id).push(m);
  }
  for (const list of byNode.values()) list.sort((a, b) => a.line - b.line);
  return { byNode, loose };
}

// ノード外のメモを ディレクトリ → ファイル → 関数 に畳む。順序はパス、行。
// 関数の外のメモは name が null の見出し無しグループに入る。
function groupLooseMemos(loose, spanOf, root, dirOf = nodeDir) {
  const files = new Map();
  for (const m of loose) {
    const f = _normFile(m.file);
    if (!files.has(f)) files.set(f, { file: m.file, dir: dirOf(m.file, root), funcs: new Map() });
    const span = spanOf(m.file, m.line);
    const fk = span ? span.start_line : 0;
    const g = files.get(f).funcs;
    if (!g.has(fk)) g.set(fk, { name: span ? span.name : null, start_line: span ? span.start_line : 0, end_line: span ? span.end_line : 0, detail: span ? span.detail : "", memos: [] });
    g.get(fk).memos.push(m);
  }
  return [...files.values()]
    .sort((a, b) => _normFile(a.file).localeCompare(_normFile(b.file)))
    .map((f) => ({
      file: f.file,
      dir: f.dir,
      funcs: [...f.funcs.values()]
        .sort((a, b) => a.start_line - b.start_line)
        .map((fn) => ({ ...fn, memos: fn.memos.sort((a, b) => a.line - b.line) })),
    }));
}

const MEMO_CATS = new Set(["draft", "ok", "warn", "error", "note"]);

function makeTreeMemoRow(m) {
  const row = document.createElement("div");
  row.className = "tmemo" + (m.source === "ai" ? " tmemo-ai" : "");
  const ln = document.createElement("span");
  ln.className = "tmemo-line";
  ln.textContent = "L" + m.line + (m.end_line > m.line ? "-" + m.end_line : "");
  const cat = document.createElement("span");
  cat.className = "tmemo-cat tmemo-cat-" + (MEMO_CATS.has(m.category) ? m.category : "none");
  const txt = document.createElement("span");
  txt.className = "tmemo-text";
  txt.textContent = (m.text || "").split("\n")[0];
  row.appendChild(ln);
  row.appendChild(cat);
  row.appendChild(txt);
  row.title = m.text + "\n\n" + m.file + ":" + m.line;
  row.onclick = (e) => {
    e.stopPropagation();
    openPeekPermanent(m.file, m.line);
  };
  return row;
}

let _treeMemoByNode = new Map();

// 木の末尾: ノードに属さないメモを、コードの構造で見せる区画。
function makeLooseMemoSection(groups) {
  const sec = document.createElement("div");
  sec.id = "tree-loose";
  const hdr = document.createElement("div");
  hdr.className = "tree-loose-hdr";
  const count = groups.reduce((n, f) => n + f.funcs.reduce((k, fn) => k + fn.memos.length, 0), 0);
  hdr.textContent = "ノード外のメモ " + count;
  hdr.title = "どのノードの関数にも入っていない行メモ。関数の「ノードにする」で木へ取り込めます";
  sec.appendChild(hdr);
  for (const f of groups) {
    const fw = document.createElement("div");
    fw.className = "loose-file band-" + (_bandIndex.get(f.dir) ?? 0);
    const fh = document.createElement("div");
    fh.className = "loose-file-hdr";
    const sp = shortPath(f.file);
    const cut = sp.lastIndexOf("/") + 1;
    const d = document.createElement("span");
    d.className = "node-sub-dir";
    d.textContent = sp.slice(0, cut);
    const fn = document.createElement("span");
    fn.className = "loose-file-name";
    fn.textContent = sp.slice(cut);
    fh.appendChild(d);
    fh.appendChild(fn);
    fh.title = f.file;
    fw.appendChild(fh);
    for (const g of f.funcs) {
      const gw = document.createElement("div");
      gw.className = "loose-func";
      if (g.name) {
        const gh = document.createElement("div");
        gh.className = "loose-func-hdr";
        const nm = document.createElement("span");
        nm.className = "loose-func-name";
        nm.textContent = g.name;
        nm.title = (g.detail || g.name) + "\n" + f.file + ":" + g.start_line + "-" + g.end_line;
        nm.onclick = (e) => { e.stopPropagation(); openPeekPermanent(f.file, g.start_line); };
        const pin = document.createElement("button");
        pin.className = "loose-func-pin";
        pin.textContent = "ノードにする";
        pin.title = "この関数を木のノードにする。下のメモはそのノードの下へ移ります";
        pin.onclick = async (e) => {
          e.stopPropagation();
          const nid = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, "0")).join("");
          await addToGraph({ id: nid, file: f.file, line: g.start_line, text: g.detail || g.name }, "", "ref", g.name);
        };
        gh.appendChild(nm);
        gh.appendChild(pin);
        gw.appendChild(gh);
      }
      g.memos.forEach((m) => gw.appendChild(makeTreeMemoRow(m)));
      fw.appendChild(gw);
    }
    sec.appendChild(fw);
  }
  return sec;
}

// ===== ジャンプスタックをノードに追加する =====
// keepStackAsNodes はスタックを入れ子のノードとして残す。スタックは戻ると消える
// 一時的なものなので、辿った経路に意味があったときだけ、ここで木へ移す。
async function keepStackAsNodes(frames) {
  let parent = selNode && graph.nodes[selNode] ? selNode : "";
  for (const f of frames) {
    const nid = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, "0")).join("");
    const before = selNode;
    await addToGraph({ id: nid, file: f.file, line: f.line, text: (f.text || "").trim() || f.name || "" }, parent, "calls", f.name || "");
    // 追加できると新しいノードが選択される。変わっていなければ失敗（エラーは状態欄に出ている）
    if (selNode === before) return;
    parent = selNode;
  }
  st(`スタックの ${frames.length} 段をノードに追加しました`);
}

// ===== ノードのホバープレビュー =====
// ツリーは調査の地図なので「このノードは何だったか」を確かめたい場面が多いが、
// クリックするとエディタが移動して、読んでいた場所を離れる。ラベルの上で少し
// 止まったときだけ、ノードの行の前後をその場に出す。ツリーはマウスがよく通る
// 場所なので、待ち時間なしで出すと通過するたびに視界を塞ぐ。
const NODE_PREVIEW_DELAY_MS = 500;
const NODE_PREVIEW_LEAVE_MS = 250; // ラベルから吹き出しへ渡る間の隙間を許す
const NODE_PREVIEW_CTX = 40;       // 前後に持つ行数（吹き出しの中でスクロールして読む）
const NODE_PREVIEW_FOCUS = 4;      // 開いた時点で見えている前後の行数
let _nodePreviewTimer = null;
let _nodePreviewHideTimer = null;
let _nodePreviewSeq = 0; // 遅れて届いた応答を捨てるための通し番号

function hideNodePreview() {
  clearTimeout(_nodePreviewTimer);
  clearTimeout(_nodePreviewHideTimer);
  _nodePreviewTimer = _nodePreviewHideTimer = null;
  _nodePreviewSeq++;
  const tt = id("node-preview");
  if (tt) tt.style.display = "none";
}

function scheduleNodePreview(anchor, node) {
  const m = node.match || {};
  if (!m.file || !m.line) return;
  clearTimeout(_nodePreviewHideTimer);
  clearTimeout(_nodePreviewTimer);
  const tt = id("node-preview");
  if (tt && tt.style.display === "block" && tt.dataset.node === node.id) return; // 同じノードへ戻った
  _nodePreviewTimer = setTimeout(() => showNodePreview(anchor, node), NODE_PREVIEW_DELAY_MS);
}

// ラベルからも吹き出しからも離れたら消す。すぐ消すと、ラベルから吹き出しへ
// マウスを移す途中の隙間で消えて、中へ入れない。
function leaveNodePreview() {
  clearTimeout(_nodePreviewTimer);
  clearTimeout(_nodePreviewHideTimer);
  _nodePreviewHideTimer = setTimeout(hideNodePreview, NODE_PREVIEW_LEAVE_MS);
}

// previewBounds は吹き出しを置ける横の範囲を返す。右端のパネルが開いているときは、
// 窓の右端ではなくパネルの左端までが使える幅（超えるとパネルに重なる）。
// 目印がパネルの中にあるときは panelLeft を返し、パネルの左へ出させる。
function previewBounds(anchor) {
  const own = anchor.closest(".side-panel");
  if (own) return { winW: window.innerWidth, panelLeft: own.getBoundingClientRect().left };
  const open = document.querySelector(".side-panel.open");
  return { winW: open ? open.getBoundingClientRect().left : window.innerWidth, panelLeft: null };
}

async function showNodePreview(anchor, node) {
  const seq = ++_nodePreviewSeq;
  const m = node.match;
  // すぐ取れるときは何も挟まない。遅い置き場（ネットワーク越しなど）で待たされた
  // ときだけ、止まっていないことを見せる
  let busyShown = false;
  const busyT = setTimeout(() => {
    if (seq !== _nodePreviewSeq || !anchor.isConnected) return;
    const tip = id("node-preview");
    const rc0 = anchor.getBoundingClientRect();
    const b0 = previewBounds(anchor);
    const p0 = previewSide(rc0, b0.winW, b0.panelLeft);
    tip.dataset.node = "";
    tip.innerHTML = '<div class="np-head"><span><span class="gn-spinner"></span>読み込み中…</span></div>';
    tip.style.width = "auto";
    tip.style.left = (p0.side === "left" ? p0.left + p0.width - 140 : Math.min(rc0.right + 36, b0.winW - 140)) + "px";
    tip.style.top = Math.max(4, rc0.top - 8) + "px";
    tip.style.display = "block";
    busyShown = true;
  }, 300);
  const code = await loadCodePreview(m.file, m.line, NODE_PREVIEW_CTX, { focusCtx: NODE_PREVIEW_FOCUS });
  clearTimeout(busyT);
  if (seq !== _nodePreviewSeq) return;
  if (!code || !anchor.isConnected) {
    if (busyShown) id("node-preview").style.display = "none";
    return;
  }
  const memo = node.memo
    ? `<div class="np-memo"><i class="codicon codicon-comment"></i> ${esc(node.memo)}</div>`
    : "";
  const tt = id("node-preview");
  tt.dataset.node = node.id;
  tt.innerHTML =
    `<div class="np-head"><span>${esc(shortPath(m.file))}:${m.line}</span></div>` +
    `<div class="np-code"><div class="np-lines">${code.html}</div></div>${memo}`;
  // 目印の横に置く。真下だと下の行を覆い、次の行へ動かすたびに吹き出しへ入って
  // しまう（クリックもできなくなる）。右に入らなければ左。右端のパネルの中から
  // 出すときは、パネルを覆わないようにその左。横がどちらも狭いときだけ真下。
  // 幅は中身の高さ（行の折り返しではなくメモの折り返し）に効くので先に決める。
  const rc = anchor.getBoundingClientRect();
  const bounds = previewBounds(anchor);
  const place = previewSide(rc, bounds.winW, bounds.panelLeft);
  const beside = place.side !== "below";
  tt.style.width = beside ? place.width + "px" : "";
  tt.style.display = "block";
  tt.onmouseenter = () => clearTimeout(_nodePreviewHideTimer);
  tt.onmouseleave = leaveNodePreview;
  tt.onclick = (e) => {
    const ln = e.target.closest(".np-line");
    if (!ln) return;
    hideNodePreview();
    openPeekPermanent(m.file, Number(ln.dataset.line));
  };
  code.apply(tt.querySelector(".np-code"));

  const w = tt.offsetWidth, h = tt.offsetHeight;
  let left = place.left, top = rc.top - 8;
  if (!beside) {
    left = Math.max(8, Math.min(rc.left, bounds.winW - w - 8));
    top = rc.bottom + 6;
    if (top + h > window.innerHeight - 8) top = rc.top - h - 6;
  }
  tt.style.left = left + "px";
  tt.style.top = Math.max(4, Math.min(top, window.innerHeight - h - 8)) + "px";
}

// 再描画・スクロール・キー操作では mouseleave が来ないまま下の行が入れ替わる。
// 吹き出しの中のスクロールは読むための操作なので除く。
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("scroll", (e) => {
    const t = e.target;
    if (t && t.closest && t.closest("#node-preview")) return;
    hideNodePreview();
  }, true);
  document.addEventListener("keydown", hideNodePreview, true);
}

function renderTree() {
  hideNodePreview();
  const el = id("tree");
  const hasParent = new Set();
  Object.values(graph.nodes).forEach((n) =>
    (n.children || []).forEach((c) => hasParent.add(c)),
  );
  const rootSet = Object.values(graph.nodes).filter(
    (n) => !hasParent.has(n.id),
  );
  // hasParent に含まれるノード（子になったノード）は rootOrder から除外する
  const rootOrder = (graph._rootOrder || []).filter(
    (id) => graph.nodes[id] && !hasParent.has(id),
  );
  const roots = rootOrder.length
    ? [
        ...rootOrder.map((id) => graph.nodes[id]),
        ...rootSet.filter((n) => !rootOrder.includes(n.id)),
      ]
    : rootSet;

  _bandIndex = computeBandIndex(roots);
  // 行メモの割り当て。関数範囲が未取得なら取りに行き、届いたら描き直す
  const treeMemos = collectTreeMemos();
  ensureFuncSpans(treeMemos.map((m) => m.file));
  const anchors = Object.values(graph.nodes).map((n) => ({ id: n.id, file: n.match?.file || "", line: n.match?.line || 0 }));
  const assigned = assignTreeMemos(treeMemos, anchors, enclosingSpan);
  _treeMemoByNode = assigned.byNode;
  const looseGroups = groupLooseMemos(assigned.loose, enclosingSpan, graph.root_dir);
  for (const f of looseGroups) if (!_bandIndex.has(f.dir)) _bandIndex.set(f.dir, _bandIndex.size % BAND_COLORS);
  el.innerHTML = "";
  const frag = document.createDocumentFragment();
  let prevRootDir;
  roots.forEach((n) => {
    frag.appendChild(makeNodeEl(n, 0, new Set(), undefined, prevRootDir));
    prevRootDir = nodeDir(n.match?.file || "", graph.root_dir);
  });
  el.appendChild(frag);

  // 親が削除されて孤立したノードを追加（折りたたまれた子孫は除外）
  const collapsedChildren = new Set();
  function collectCollapsed(nodeId, visited = new Set()) {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    (graph.nodes[nodeId]?.children || []).forEach((cid) => {
      collapsedChildren.add(cid);
      collectCollapsed(cid, visited);
    });
  }
  Object.values(graph.nodes).forEach((n) => {
    if (n.expanded === false) collectCollapsed(n.id);
  });
  Object.values(graph.nodes).forEach((n) => {
    if (
      hasParent.has(n.id) &&
      !collapsedChildren.has(n.id) &&
      !el.querySelector(`[data-id="${n.id}"]`)
    )
      el.appendChild(makeNodeEl(n, 0));
  });

  if (looseGroups.length) el.appendChild(makeLooseMemoSection(looseGroups));
  markNodeFuncs(el);
}

// ノードの関数。検索からピンしたノードは enclosing_function を持つが、
// MCP やコールツリーから足したノードは持たないので、関数範囲から引く。
function nodeFunc(node) {
  const m = node?.match || {};
  if (m.enclosing_function?.name) return { name: m.enclosing_function.name, line: m.enclosing_function.start_line };
  const s = m.file && m.line ? enclosingSpan(m.file, m.line) : null;
  return s ? { name: s.name, line: s.start_line } : null;
}

// 表示順で関数が変わった行と、潜った先から戻ってきた行に、その行の関数名を付ける。
// 範囲が未取得のファイルは ensureFuncSpans が届いてから描き直す。
function markNodeFuncs(el) {
  const rows = [...el.querySelectorAll(".node-row")];
  ensureFuncSpans(rows.map((r) => graph.nodes[r.dataset.id]?.match?.file || ""));
  const fns = rows.map((r) => nodeFunc(graph.nodes[r.dataset.id]));
  const kinds = funcMarks(rows.map((r, i) => ({ depth: +r.dataset.depth || 0, fn: fns[i]?.name || "" })));
  rows.forEach((row, i) => {
    if (!kinds[i]) return;
    const f = fns[i];
    const node = graph.nodes[row.dataset.id];
    const chip = document.createElement("span");
    chip.className = "node-fn" + (kinds[i] === "return" ? " node-fn-return" : "");
    chip.textContent = (kinds[i] === "return" ? "↩ " : "") + f.name + "()";
    chip.title = kinds[i] === "return"
      ? `${f.name}() に戻った（クリックで関数の先頭へ）`
      : `${f.name}() の中（クリックで関数の先頭へ）`;
    chip.onclick = (e) => {
      e.stopPropagation();
      if (f.line > 0) openPeekPermanent(node.match.file, f.line);
    };
    const body = row.querySelector(".node-body") || row.children[2];
    if (body && body.nextSibling) row.insertBefore(chip, body.nextSibling);
    else row.appendChild(chip);
  });
}

// ===== VIEW TOGGLE =====
function toggleView() {
  graphSel.clear();
  viewMode = viewMode === "tree" ? "graph" : "tree";
  id("btn-view").textContent = viewMode === "tree" ? "グラフ" : "ツリー";
  id("tree").style.display = viewMode === "tree" ? "" : "none";
  id("drop-root").style.display = "none";
  id("graph-view").style.display = viewMode === "graph" ? "block" : "none";
  const isGraph = viewMode === "graph";
  id("tree-toolbar").style.display = isGraph ? "none" : "";
  if (isGraph) setTimeout(renderGraph, 50);
  else renderTree();
}

// ===== D3 GRAPH VIEW =====
function computeDepths(nodes, edges) {
  const depths = {},
    hasParent = new Set(
      (edges || []).filter((e) => e.label !== "seq").map((e) => e.to),
    );
  const roots = Object.values(nodes).filter((n) => !hasParent.has(n.id));
  const visiting = new Set();
  function visit(nid, d) {
    if (visiting.has(nid)) return;
    visiting.add(nid);
    depths[nid] = d;
    (nodes[nid]?.children || []).forEach((c) => visit(c, d + 1));
    visiting.delete(nid);
  }
  roots.forEach((n) => visit(n.id, 0));
  return depths;
}

function loadD3() {
  return new Promise((resolve, reject) => {
    if (typeof d3 !== "undefined") {
      resolve();
      return;
    }
    // Monaco の AMD loader と衝突しないよう define を一時退避
    const savedDefine = window.define;
    window.define = undefined;
    const s = document.createElement("script");
    s.src = "/js/vendor/d3.min.js";
    s.onload = () => {
      window.define = savedDefine;
      resolve();
    };
    s.onerror = () => {
      window.define = savedDefine;
      reject(new Error("D3 load failed"));
    };
    document.head.appendChild(s);
  });
}

// 階層ツリーレイアウト計算（左→右展開）
function treeLayout(nodeArr, edgeArr) {
  const XG = 200,
    YG = 70;
  const childMap = {},
    pos = {};
  nodeArr.forEach((n) => (childMap[n.id] = []));
  edgeArr
    .filter((e) => e.label !== "seq")
    .forEach((e) => {
      if (childMap[e.source] !== undefined) childMap[e.source].push(e.target);
    });
  const hasParent = new Set(
    edgeArr.filter((e) => e.label !== "seq").map((e) => e.target),
  );
  const roots = nodeArr.filter((n) => !hasParent.has(n.id));
  let cursor = 0;
  const placing = new Set();
  function place(nid, depth) {
    if (placing.has(nid)) return; // 循環ガード
    placing.add(nid);
    const kids = childMap[nid] || [];
    if (!kids.length) {
      pos[nid] = { x: depth * XG + 90, y: cursor * YG + 50 };
      cursor++;
      placing.delete(nid);
      return;
    }
    const start = cursor;
    kids.forEach((c) => place(c, depth + 1));
    const end = cursor - 1;
    pos[nid] = { x: depth * XG + 90, y: ((start + end) / 2) * YG + 50 };
    placing.delete(nid);
  }
  roots.forEach((r) => place(r.id, 0));
  // 孤立ノード（エッジなし）
  nodeArr.forEach((n) => {
    if (!pos[n.id]) {
      pos[n.id] = { x: 90, y: cursor * YG + 50 };
      cursor++;
    }
  });
  return pos;
}

async function renderGraph() {
  try {
    await loadD3();
  } catch (e) {
    st("D3 読み込み失敗: " + e);
    return;
  }
  if (typeof d3 === "undefined") {
    st("D3 初期化失敗");
    return;
  }
  const container = id("graph-view");
  container.innerHTML = "";
  if (d3sim) {
    d3sim.stop();
    d3sim = null;
  }

  const depths = computeDepths(graph.nodes, graph.edges);
  const nodeArr = Object.values(graph.nodes);
  if (!nodeArr.length) {
    container.innerHTML =
      '<div style="color:#555;padding:20px">ノードなし</div>';
    return;
  }
  const edgeArr = (graph.edges || []).map((e) => ({
    source: e.from,
    target: e.to,
    label: e.label,
  }));

  container.style.position = "relative";
  const toolbar = document.createElement("div");
  toolbar.style.cssText =
    "position:absolute;top:6px;right:8px;display:flex;gap:4px;z-index:var(--z-overlay);pointer-events:all";
  const btnMemo = document.createElement("button");
  btnMemo.innerHTML = '<i class="codicon codicon-comment" style="font-size:12px;margin-right:4px"></i>メモ';
  btnMemo.style.cssText = `font-size:11px;padding:2px 8px;background:${showMemos ? "#094771" : "#3c3c3c"};color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer`;
  btnMemo.onclick = () => {
    showMemos = !showMemos;
    renderGraph();
  };

  const btnPng = document.createElement("button");
  btnPng.innerHTML = '<i class="codicon codicon-file-media" style="font-size:12px;margin-right:4px"></i>PNG';
  btnPng.style.cssText =
    "font-size:11px;padding:2px 8px;background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer";
  btnPng.onclick = exportGraphPNG;

  const btnDrawio = document.createElement("button");
  btnDrawio.innerHTML = '<i class="codicon codicon-export" style="font-size:12px;margin-right:4px"></i>draw.io';
  btnDrawio.style.cssText =
    "font-size:11px;padding:2px 8px;background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer";
  btnDrawio.onclick = exportGraphDrawio;

  const btnExpand = document.createElement("button");
  btnExpand.textContent = "⇔ 伸ばす";
  btnExpand.style.cssText =
    "font-size:11px;padding:2px 8px;background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer";

  const btnShrink = document.createElement("button");
  btnShrink.textContent = "⇔ 縮める";
  btnShrink.style.cssText =
    "font-size:11px;padding:2px 8px;background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer";

  const btnColor = document.createElement("button");
  btnColor.textContent = nodeColorPresetLabel();
  btnColor.title = "ノード色: 鮮 → 淡 → 暗 の順に切り替え";
  btnColor.style.cssText =
    "font-size:11px;padding:2px 8px;background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:3px;cursor:pointer";
  btnColor.onclick = () => {
    cycleNodeColorPreset();
    renderGraph();
  };

  const btnFit = document.createElement("button");
  btnFit.textContent = "全体を表示";
  btnFit.style.cssText = btnExpand.style.cssText;
  btnFit.title = "ノードの配置を変えず、全体が収まる倍率に調整";
  toolbar.style.flexWrap = "wrap";
  toolbar.style.maxWidth = "calc(100% - 16px)";
  toolbar.append(btnFit, btnShrink, btnExpand, btnColor, btnMemo, btnPng, btnDrawio);
  container.appendChild(toolbar);
  const legend = document.createElement("div");
  legend.textContent = "実線: ノード間の関係　／　橙の破線: 処理順（ルートの並び順による自動線を含む）";
  legend.style.cssText = "position:absolute;bottom:6px;left:8px;right:8px;color:#aaa;background:#1e1e1ee6;font:11px var(--font-ui);padding:4px 6px;pointer-events:none;z-index:var(--z-overlay)";
  container.appendChild(legend);

  const W = container.offsetWidth || 800;
  const H = container.offsetHeight || 600;
  if (W < 10 || H < 10) {
    setTimeout(renderGraph, 100);
    return;
  }
  const NW = 180;
  const NH = () => 64;
  const SN_LINE_H = 16;
  const SN_MAX_LINES = 6;
  function memoLines(d) {
    if (!showMemos || !d.memo) return [];
    return wrapTextNL(d.memo, 22, SN_MAX_LINES);
  }

  const pos = treeLayout(nodeArr, edgeArr);
  nodeArr.forEach((n) => {
    if (n.gx === undefined) {
      n.gx = pos[n.id].x;
      n.gy = pos[n.id].y;
    }
  });

  const svg = d3
    .select(container)
    .append("svg")
    .attr("width", W)
    .attr("height", H)
    .style("display", "block");
  const root = svg.append("g");
  const zoom = d3
      .zoom()
      .scaleExtent([0.01, 4])
      .on("zoom", (e) => root.attr("transform", e.transform));
  svg.call(zoom);
  svg.on("click", () => {
    graphSel.clear();
    refreshGraphSel();
  });

  const defs = svg.append("defs");
  defs
    .append("marker")
    .attr("id", "arr")
    .attr("viewBox", "0 -4 8 8")
    .attr("refX", 8)
    .attr("refY", 0)
    .attr("markerWidth", 6)
    .attr("markerHeight", 6)
    .attr("orient", "auto")
    .append("path")
    .attr("d", "M0,-4L8,0L0,4")
    .attr("fill", "#555");
  defs
    .append("marker")
    .attr("id", "arr-seq")
    .attr("viewBox", "0 -4 8 8")
    .attr("refX", 8)
    .attr("refY", 0)
    .attr("markerWidth", 6)
    .attr("markerHeight", 6)
    .attr("orient", "auto")
    .append("path")
    .attr("d", "M0,-4L8,0L0,4")
    .attr("fill", "#d4875a");
  const flt = defs
    .append("filter")
    .attr("id", "sticky-shadow")
    .attr("x", "-15%")
    .attr("y", "-15%")
    .attr("width", "140%")
    .attr("height", "140%");
  flt
    .append("feDropShadow")
    .attr("dx", "2")
    .attr("dy", "3")
    .attr("stdDeviation", "3")
    .attr("flood-color", "#00000077");

  const linkG = root.append("g");
  const labelG = root.append("g");
  const nodeG = root.append("g");

  function nodeById(id_) {
    return nodeArr.find((n) => n.id === id_);
  }
  function edgePath(e) {
    const s = nodeById(e.source),
      t = nodeById(e.target);
    if (!s || !t) return "";
    if (e.label === "seq") {
      const sx = s.gx,
        sy = s.gy + NH() / 2;
      const tx = t.gx,
        ty = t.gy - NH() / 2;
      const my = (sy + ty) / 2;
      return `M${sx},${sy} C${sx},${my} ${tx},${my} ${tx},${ty}`;
    }
    const sx = s.gx + NW / 2,
      sy = s.gy;
    const tx = t.gx - NW / 2,
      ty = t.gy;
    const mx = (sx + tx) / 2;
    return `M${sx},${sy} C${mx},${sy} ${mx},${ty} ${tx},${ty}`;
  }

  linkG
    .selectAll("path.edge-hit")
    .data(edgeArr)
    .enter()
    .append("path")
    .attr("class", "edge-hit")
    .attr("fill", "none")
    .attr("stroke", "transparent")
    .attr("stroke-width", 12)
    .attr("d", edgePath)
    .style("cursor", "pointer")
    .on("click", (e, d) => {
      e.stopPropagation();
      showEdgeMenu(e, d);
    });

  linkG
    .selectAll("path.edge-vis")
    .data(edgeArr)
    .enter()
    .append("path")
    .attr("class", "edge-vis")
    .attr("fill", "none")
    .attr("stroke", (e) => (e.label === "seq" ? "#d4875a" : "#444"))
    .attr("stroke-width", 1.5)
    .attr("stroke-dasharray", (e) => (e.label === "seq" ? "6,4" : "none"))
    .attr("marker-end", (e) =>
      e.label === "seq" ? "url(#arr-seq)" : "url(#arr)",
    )
    .attr("d", edgePath);

  const hasParentSet = new Set(
    edgeArr.filter((e) => e.label !== "seq").map((e) => e.target),
  );
  const rootNodes = nodeArr
    .filter((n) => !hasParentSet.has(n.id))
    .sort((a, b) => a.gy - b.gy);
  const autoSeqArr = [];
  for (let i = 0; i < rootNodes.length - 1; i++)
    autoSeqArr.push({
      source: rootNodes[i].id,
      target: rootNodes[i + 1].id,
      label: "seq",
    });

  linkG
    .selectAll("path.auto-seq")
    .data(autoSeqArr)
    .enter()
    .append("path")
    .attr("class", "auto-seq")
    .attr("fill", "none")
    .attr("stroke", "#d4875a")
    .attr("stroke-width", 1.5)
    .attr("stroke-dasharray", "6,4")
    .attr("marker-end", "url(#arr-seq)")
    .attr("d", edgePath);

  const linkLabel = labelG
    .selectAll("text")
    .data(edgeArr.filter((e) => e.label && e.label !== "ref"))
    .enter()
    .append("text")
    .text((d) => d.label)
    .attr("fill", "#888")
    .attr("font-size", "10px")
    .attr("text-anchor", "middle")
    .attr("x", (d) => {
      const s = nodeById(d.source),
        t = nodeById(d.target);
      return s && t ? (s.gx + NW / 2 + t.gx - NW / 2) / 2 : 0;
    })
    .attr("y", (d) => {
      const s = nodeById(d.source),
        t = nodeById(d.target);
      return s && t ? (s.gy + t.gy) / 2 : 0;
    });

  let tempLine = null,
    edgeSrc = null;

  const node = nodeG
    .selectAll("g")
    .data(nodeArr)
    .enter()
    .append("g")
    .attr("class", (d) => "gnode" + (selNode === d.id ? " sel" : ""))
    .attr("transform", (d) => `translate(${d.gx},${d.gy})`)
    .call(
      d3
        .drag()
        .on("start", function (e, d) {
          if (e.sourceEvent.shiftKey) {
            edgeSrc = d;
            const svgPt = svg.node().createSVGPoint();
            svgPt.x = e.sourceEvent.clientX;
            svgPt.y = e.sourceEvent.clientY;
            const pt = svgPt.matrixTransform(
              root.node().getScreenCTM().inverse(),
            );
            tempLine = root
              .append("line")
              .attr("class", "temp-edge")
              .attr("x1", d.gx)
              .attr("y1", d.gy)
              .attr("x2", pt.x)
              .attr("y2", pt.y)
              .attr("stroke", "#007acc")
              .attr("stroke-width", 1.5)
              .attr("stroke-dasharray", "6,3")
              .attr("pointer-events", "none");
          } else {
            if (!graphSel.has(d.id)) {
              graphSel.clear();
              graphSel.add(d.id);
              refreshGraphSel();
            }
          }
        })
        .on("drag", function (e, d) {
          if (edgeSrc) {
            const svgPt = svg.node().createSVGPoint();
            svgPt.x = e.sourceEvent.clientX;
            svgPt.y = e.sourceEvent.clientY;
            const pt = svgPt.matrixTransform(
              root.node().getScreenCTM().inverse(),
            );
            tempLine.attr("x2", pt.x).attr("y2", pt.y);
            nodeG.selectAll("g.gnode rect.hover-hl").attr("stroke-width", 1.5);
            const hover = nodeArr.find(
              (n) =>
                n.id !== edgeSrc.id &&
                Math.abs(n.gx - pt.x) < NW / 2 &&
                Math.abs(n.gy - pt.y) < NH() / 2,
            );
            if (hover) {
              nodeG
                .selectAll("g.gnode")
                .filter((n) => n.id === hover.id)
                .select("rect")
                .attr("stroke-width", 3);
            }
          } else {
            if (graphSel.size > 1 && graphSel.has(d.id)) {
              graphSel.forEach((id) => {
                const n = nodeArr.find((n) => n.id === id);
                if (n) {
                  n.gx += e.dx;
                  n.gy += e.dy;
                }
              });
              nodeG
                .selectAll("g.gnode")
                .filter((n) => graphSel.has(n.id))
                .attr("transform", (n) => `translate(${n.gx},${n.gy})`);
            } else {
              d.gx += e.dx;
              d.gy += e.dy;
              d3.select(this).attr("transform", `translate(${d.gx},${d.gy})`);
            }
            linkG.selectAll("path").attr("d", edgePath);
            rootNodes.sort((a, b) => a.gy - b.gy);
            autoSeqArr.length = 0;
            for (let i = 0; i < rootNodes.length - 1; i++)
              autoSeqArr.push({
                source: rootNodes[i].id,
                target: rootNodes[i + 1].id,
                label: "seq",
              });
            linkG
              .selectAll("path.auto-seq")
              .data(autoSeqArr)
              .attr("d", edgePath);
            linkLabel
              .attr("x", (d) => {
                const s = nodeById(d.source),
                  t = nodeById(d.target);
                return s && t ? (s.gx + NW / 2 + t.gx - NW / 2) / 2 : 0;
              })
              .attr("y", (d) => {
                const s = nodeById(d.source),
                  t = nodeById(d.target);
                return s && t ? (s.gy + t.gy) / 2 : 0;
              });
          }
        })
        .on("end", function (e, _d) {
          if (edgeSrc && tempLine) {
            tempLine.remove();
            tempLine = null;
            nodeG.selectAll("g.gnode rect").attr("stroke-width", 1.5);
            const svgPt = svg.node().createSVGPoint();
            svgPt.x = e.sourceEvent.clientX;
            svgPt.y = e.sourceEvent.clientY;
            const pt = svgPt.matrixTransform(
              root.node().getScreenCTM().inverse(),
            );
            const tgt = nodeArr.find(
              (n) =>
                n.id !== edgeSrc.id &&
                Math.abs(n.gx - pt.x) < NW / 2 &&
                Math.abs(n.gy - pt.y) < NH() / 2,
            );
            if (tgt) addGraphEdge(edgeSrc.id, tgt.id, edgeMode);
            edgeSrc = null;
          }
        }),
    )
    .on("click", (e, d) => {
      e.stopPropagation();
      if (e.ctrlKey || e.metaKey) {
        if (graphSel.has(d.id)) graphSel.delete(d.id);
        else graphSel.add(d.id);
      } else {
        graphSel.clear();
        graphSel.add(d.id);
        selectNode(d.id);
      }
      refreshGraphSel();
    })
    .on("contextmenu", (e, d) => {
      e.preventDefault();
      e.stopPropagation();
      graphSel.clear();
      graphSel.add(d.id);
      selectNode(d.id, { skipOpen: true });
      refreshGraphSel();
      const node = graph.nodes[d.id];
      if (node) showNodeLabelCtxMenu(null, node, node.match || {}, e.clientX, e.clientY);
    })
    .on("mouseenter", (e, d) => {
      if (d.memo) showMemoTip(e, d);
    })
    .on("mousemove", (e) => {
      moveMemoTip(e);
      d3.select(e.currentTarget).style(
        "cursor",
        e.shiftKey ? "crosshair" : "grab",
      );
    })
    .on("mouseleave", () => hideMemoTip());

  node
    .append("rect")
    .attr("width", NW)
    .attr("height", NH())
    .attr("x", -NW / 2)
    .attr("y", -NH() / 2)
    .attr("rx", 4)
    .attr("fill", (d) => NODE_COLORS[Math.min(depths[d.id] || 0, 4)] + "22")
    .attr("stroke", (d) => NODE_COLORS[Math.min(depths[d.id] || 0, 4)])
    .attr("stroke-width", 1.5);

  // 描いた SVG の文字幅を実測して、日本語でも英字でもラベルを箱の中に収める
  node.each(function (d) {
    const g = d3.select(this);
    const fullLabel = d.label || (d.match?.text || "").trim() || "";
    const fullPath = (d.match?.file || "") + (d.match?.line ? ":" + d.match.line : "");
    g.append("title").text(fullLabel + "\n" + fullPath);
    const text = g.append("text").attr("text-anchor", "middle")
      .attr("fill", "#e0e0e0").style("font", "11px Consolas, monospace");
    const chars = Array.from(fullLabel.replace(/\s+/g, " "));
    for (let line = 0; line < 2 && chars.length; line++) {
      const span = text.append("tspan").attr("x", 0).attr("y", -14 + line * 15);
      let value = "";
      while (chars.length) {
        const candidate = value + chars[0];
        span.text(candidate);
        if (span.node().getComputedTextLength() > NW - 20) break;
        value = candidate; chars.shift();
      }
      if (line === 1 && chars.length) {
        span.text(value + "…");
        while (value && span.node().getComputedTextLength() > NW - 20) {
          value = Array.from(value).slice(0, -1).join("");
          span.text(value + "…");
        }
      } else span.text(value);
    }
    const pathText = g.append("text").attr("text-anchor", "middle")
      .attr("y", 21).attr("fill", "#a0a0ad").style("font", "10px Consolas, monospace");
    let path = fullPath;
    pathText.text(path);
    while (path && pathText.node().getComputedTextLength() > NW - 20) {
      path = Array.from(path).slice(1).join("");
      pathText.text("…" + path);
    }
  });

  node.each(function (d) {
    const ml = memoLines(d);
    if (!ml.length) return;
    const g = d3.select(this);
    const SNW = NW + 16;
    const FOLD = 12;
    const SNH = ml.length * SN_LINE_H + 22;
    const noteY = NH() / 2;
    const ng = g
      .append("g")
      .attr("transform", `translate(${-SNW / 2},${noteY})`)
      .attr("filter", "url(#sticky-shadow)");
    ng.append("path")
      .attr(
        "d",
        `M0,0 L${SNW - FOLD},0 L${SNW},${FOLD} L${SNW},${SNH} L0,${SNH} Z`,
      )
      .attr("fill", "#fef08a")
      .attr("stroke", "none");
    ng.append("path")
      .attr("d", `M${SNW - FOLD},0 L${SNW},${FOLD} L${SNW - FOLD},${FOLD} Z`)
      .attr("fill", "#c8a200");
    ml.forEach((line, i) => {
      ng.append("text")
        .text(line || " ")
        .attr("x", 8)
        .attr("y", 16 + i * SN_LINE_H)
        .attr("font-size", "11px")
        .attr("fill", "#111")
        .attr("font-family", "Consolas,monospace");
    });
  });

  function scaleNodes(factor) {
    const cx = nodeArr.reduce((s, n) => s + n.gx, 0) / nodeArr.length;
    const cy = nodeArr.reduce((s, n) => s + n.gy, 0) / nodeArr.length;
    nodeArr.forEach((n) => {
      n.gx = cx + (n.gx - cx) * factor;
      n.gy = cy + (n.gy - cy) * factor;
    });
    nodeG
      .selectAll("g.gnode")
      .attr("transform", (d) => `translate(${d.gx},${d.gy})`);
    linkG.selectAll("path").attr("d", edgePath);
    rootNodes.sort((a, b) => a.gy - b.gy);
    autoSeqArr.length = 0;
    for (let i = 0; i < rootNodes.length - 1; i++)
      autoSeqArr.push({
        source: rootNodes[i].id,
        target: rootNodes[i + 1].id,
        label: "seq",
      });
    linkG.selectAll("path.auto-seq").data(autoSeqArr).attr("d", edgePath);
    linkLabel
      .attr("x", (d) => {
        const s = nodeById(d.source),
          t = nodeById(d.target);
        return s && t ? (s.gx + NW / 2 + t.gx - NW / 2) / 2 : 0;
      })
      .attr("y", (d) => {
        const s = nodeById(d.source),
          t = nodeById(d.target);
        return s && t ? (s.gy + t.gy) / 2 : 0;
      });
  }
  function fitGraph() {
    const bounds = root.node().getBBox();
    const top = toolbar.offsetHeight + 20;
    const bottom = legend.offsetHeight + 20;
    const width = Math.max(1, W - 40);
    const height = Math.max(1, H - top - bottom);
    const k = Math.max(0.01, Math.min(1, width / Math.max(1, bounds.width), height / Math.max(1, bounds.height)));
    svg.call(zoom.transform, d3.zoomIdentity
      .translate(W / 2 - k * (bounds.x + bounds.width / 2),
        top + height / 2 - k * (bounds.y + bounds.height / 2)).scale(k));
  }
  btnFit.onclick = fitGraph;
  fitGraph();
  btnExpand.onclick = () => scaleNodes(1.2);
  btnShrink.onclick = () => scaleNodes(1 / 1.2);
}

function showEdgeMenu(e, edgeData) {
  document.querySelectorAll(".edge-menu").forEach((el) => el.remove());
  const menu = document.createElement("div");
  menu.className = "edge-menu";
  menu.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;
    background:#2d2d2d;border:1px solid #555;border-radius:3px;
    padding:4px 0;z-index:var(--z-context-menu);font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,0.5)`;
  const del = document.createElement("div");
  del.textContent = "× エッジを削除";
  del.style.cssText = "padding:4px 12px;cursor:pointer;color:#f88";
  del.onmouseenter = () => (del.style.background = "#3a2020");
  del.onmouseleave = () => (del.style.background = "");
  del.onclick = async () => {
    menu.remove();
    await deleteGraphEdge(edgeData.source, edgeData.target);
  };
  menu.appendChild(del);
  document.body.appendChild(menu);
  setTimeout(
    () =>
      document.addEventListener("click", () => menu.remove(), { once: true }),
    0,
  );
}

async function deleteGraphEdge(from, to) {
  const fromId = typeof from === "object" ? from.id : from;
  const toId = typeof to === "object" ? to.id : to;
  const r = await fetch("/api/graph/edge/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from: fromId, to: toId }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  graph.edges = graph.edges.filter(
    (e) => !(e.from === fromId && e.to === toId),
  );
  if (graph.nodes[fromId])
    graph.nodes[fromId].children = (graph.nodes[fromId].children || []).filter(
      (c) => c !== toId,
    );
  renderGraph();
  st("エッジ削除");
}

async function autoConnectSeq() {
  const hasParent = new Set(
    (graph.edges || [])
      .filter((e) => e.label !== "seq")
      .map((e) => e.to || e.target),
  );
  const roots = Object.values(graph.nodes)
    .filter((n) => !hasParent.has(n.id))
    .sort((a, b) => (a.gy ?? 0) - (b.gy ?? 0));

  let count = 0;
  for (let i = 0; i < roots.length - 1; i++) {
    const from = roots[i].id,
      to = roots[i + 1].id;
    const exists = graph.edges.some(
      (e) =>
        (e.from || e.source) === from &&
        (e.to || e.target) === to &&
        e.label === "seq",
    );
    if (!exists) {
      await addGraphEdge(from, to, "seq");
      count++;
    }
  }
  st(
    count > 0 ? `処理順エッジを ${count} 本追加` : "追加するエッジはありません",
  );
}

async function addGraphEdge(fromId, toId, label = "ref") {
  const r = await fetch("/api/graph/edge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      from: fromId,
      to: toId,
      label,
      id: fromId.slice(0, 8) + "->" + toId.slice(0, 8),
    }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  graph.edges.push(d);
  if (
    label !== "seq" &&
    graph.nodes[fromId] &&
    !graph.nodes[fromId].children?.includes(toId)
  )
    (graph.nodes[fromId].children = graph.nodes[fromId].children || []).push(
      toId,
    );
  renderGraph();
  st("エッジ追加");
}

function refreshGraphSel() {
  d3.selectAll(".gnode").classed("sel", (d) => d.id === selNode);
  d3.selectAll(".gnode").classed("multi-sel", (d) => graphSel.has(d.id));
}

function makeNodeBody(node, m) {
  const body = document.createElement("div");
  body.className = "node-body";
  const matchText = (m.text || "").trim();
  const lbl = document.createElement("div");
  lbl.className = "node-label";
  // 「関数名 — 説明」は名前だけ太く。全部同じ太さだと目が止まる場所が無い。
  const { head, rest } = splitNodeLabel(node.label || matchText || labelFrom(m));
  const headEl = document.createElement("span");
  headEl.className = "node-label-head";
  headEl.textContent = head;
  lbl.appendChild(headEl);
  if (rest) {
    const restEl = document.createElement("span");
    restEl.className = "node-label-rest";
    restEl.textContent = " " + rest;
    lbl.appendChild(restEl);
  }
  const sub = document.createElement("div");
  sub.className = "node-sub";
  const subLink = document.createElement("span");
  // ディレクトリは帯が担うので薄く、ファイル名と行だけ読める濃さにする
  const sp = shortPath(m.file || "");
  const cut = sp.lastIndexOf("/") + 1;
  const dirEl = document.createElement("span");
  dirEl.className = "node-sub-dir";
  dirEl.textContent = sp.slice(0, cut);
  const fileEl = document.createElement("span");
  fileEl.className = "node-sub-file";
  fileEl.textContent = sp.slice(cut) + (m.line ? ":" + m.line : "");
  subLink.appendChild(dirEl);
  subLink.appendChild(fileEl);
  subLink.title = "Ctrl+クリックでエディタで開く";
  subLink.style.cssText = "cursor:pointer;text-decoration:underline";
  subLink.onclick = (e) => {
    e.stopPropagation();
    if (e.ctrlKey || e.metaKey) openFile(m.file, m.line);
  };
  sub.appendChild(subLink);
  // ピン時の行と現在の行が食い違っているノード。外部の編集で位置がずれても
  // grepnavi は気づかず、古い行番号を普通に指し続けるので必ず見せる。
  const drift = _driftedNodes.get(node.id);
  if (drift) {
    const chip = document.createElement("button");
    chip.className = "node-drift";
    chip.textContent = drift.file_gone ? "読めず" : drift.missing ? "行なし" : "ずれ";
    chip.onclick = (e) => { e.stopPropagation(); moveNodeToCursorLine(node); };
    chip.title =
      "ピンしたとき: " + drift.expected +
      (drift.file_gone
        ? "\n現在: ファイルが読めません（削除または移動された可能性）"
        : drift.missing
        ? "\n現在: この行はファイル末尾を超えています"
        : "\n現在の行: " + (drift.actual || "(空行)")) +
      "\n\nクリックすると、エディタのカーソル行へ移動します";
    sub.appendChild(chip);
  }
  // 別ツリーのノード。グラフは root を切り替えても残るので、linux の調査に
  // openssl のノードが混ざりうる。見比べる使い方は許すが、出自は必ず見せる。
  const foreign = foreignRootName(m.file || "", projectRoot);
  if (foreign) {
    const chip = document.createElement("span");
    chip.className = "node-foreign";
    chip.textContent = foreign;
    chip.title = "現在のルートの外です\n" + (m.file || "");
    sub.appendChild(chip);
  }
  const ifdefText = (m.ifdef_stack || [])
    .map((f) => "#" + f.directive + " " + f.condition)
    .join(" > ");
  if (ifdefText) {
    const ifd = document.createElement("div");
    ifd.className = "node-ifdef";
    ifd.textContent = ifdefText;
    body.appendChild(lbl);
    body.appendChild(sub);
    body.appendChild(ifd);
  } else {
    body.appendChild(lbl);
    body.appendChild(sub);
  }
  return { body, lbl };
}

// ノードをエディタのカーソル行へ移す。右クリックメニューと「ずれ」印の
// 両方から呼ぶ。印を押しても直せないと、印を見た人が次に何をすればよいか分からない。
async function moveNodeToCursorLine(node) {
  const cur = typeof monacoEditor !== "undefined" && monacoEditor?.getPosition();
  const openFileNow = tabs[activeTabIdx]?.file;
  if (!cur || !openFileNow) { st("エディタでファイルを開き、移動先の行にカーソルを置いてください"); return; }
  // ファイルをまたぐ移動は別の操作。黙って付け替えると元の位置が失われる。
  if (!_samePath(openFileNow, node.match?.file)) {
    st("別ファイルには移動できません（このノードは " + shortPath(node.match?.file || "") + "）");
    return;
  }
  if (cur.lineNumber === node.match?.line) { st("すでにその行です"); return; }
  const from = node.match?.line;
  const r = await fetch("/api/graph/node/" + node.id, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ line: cur.lineNumber }),
  }).catch(() => null);
  if (!r || !r.ok) { st("移動に失敗しました"); return; }
  await loadGraph();
  st(`ノードを ${from} → ${cur.lineNumber} 行へ移動しました`);
}

// 二段階キー移動: 全 source を退避してから書き戻す共通ヘルパー。
// 1件ずつ適用すると、連鎖する移動 (::5→::6 と ::6→::7 が同時に来た場合など)
// で適用順次第では移動先が既存キーに見えて取りこぼす。
// このファイルは insertions.js より先に読み込まれるため、healAnchors (このファイル)
// と applyShift/_moveKeys (insertions.js) の両方から共有する。
function _stageKeyMoves(m, movePairs) {
  const staged = {};
  for (const [from, to] of movePairs) {
    if (from in m) { staged[to] = m[from]; delete m[from]; }
  }
  Object.assign(m, staged);
}

// ピン位置がずれているノード: node_id → {expected, actual, missing}
// 判定はサーバ側（ファイルを読む必要があるため）。renderTree の前に取り直す。
const _driftedNodes = new Map();

// ピン位置の自動追従。アンカーテキストが一意に1行だけ一致した項目はサーバが
// 移動し、こちらは同じ移動を手元（localStorage / メモリ上の graph）へ適用する。
// loadGraph を呼び直すとその中の heal が再帰するので、手元適用で済ませる。
async function healAnchors(file) {
  try {
    // デバウンス中の保存が heal と交差すると、旧キーの再アップロードで
    // ずれた行がアンカーとして確定してしまう。保留中のときだけ先に流す。
    if (typeof _memoSaveTimer !== "undefined" && _memoSaveTimer) await _flushMemoSave();
    const r = await fetch("/api/graph/anchors/heal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(file ? { file } : {}),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const memos = getLineMemos(), cats = getLineMemoCategories(), srcs = getLineMemoSources();
    const movePairs = [];
    for (const m of d.healed || []) {
      if (m.memo_key) {
        movePairs.push([m.memo_key, m.file + "::" + m.to_line]);
      } else if (m.node_id && graph?.nodes?.[m.node_id]?.match) {
        graph.nodes[m.node_id].match.line = m.to_line;
      }
    }
    // 連鎖する移動を1件ずつ適用すると取りこぼすため、_stageKeyMoves で
    // 全 source を退避してから書き戻す (insertions.js の _moveKeys と同じ規約)。
    const memoMoved = movePairs.filter(([from]) => from in memos).length;
    if (memoMoved) {
      _stageKeyMoves(memos, movePairs);
      _stageKeyMoves(cats, movePairs);
      _stageKeyMoves(srcs, movePairs);
      // サーバ側で移動済みの状態に合わせるだけなので再保存はしない
      localStorage.setItem("grepnavi-line-memos", JSON.stringify(memos));
      localStorage.setItem("grepnavi-line-memo-categories", JSON.stringify(cats));
      localStorage.setItem("grepnavi-line-memo-sources", JSON.stringify(srcs));
    }
    if (file) {
      // file 指定時のレスポンスはそのファイル分の drifted しか含まないため、
      // 全クリアすると他ファイルのずれチップまで消えてしまう。対象ファイル分だけ入れ替える。
      for (const [k, v] of _driftedNodes) if (_samePath(v.file, file)) _driftedNodes.delete(k);
      for (const [k, v] of _driftedMemos) if (_samePath(v.file, file)) _driftedMemos.delete(k);
    } else {
      _driftedNodes.clear();
      _driftedMemos.clear();
    }
    for (const a of d.drifted || []) {
      if (a.node_id) _driftedNodes.set(a.node_id, a);
      else if (a.memo_key) _driftedMemos.set(a.memo_key, a);
    }
    return d;
  } catch (_) {
    return null; // 追従できなくても本体の描画は続ける（ずれチップが残るだけ）
  }
}

// ===== ノードフィールド編集モーダル：共通ファクトリ =====
// PUT /api/graph/node/<id> でフィールドを更新するモーダル群（ラベル/メモ/行番号）の生成。
function createNodeFieldModal({
  modalId, inputId, okId, cancelId,
  enterSubmits = true,      // false: Ctrl+Enter で保存（textarea 用途）
  initInput,                // (node, inputEl) => void  モーダルを開く時の初期化
  buildBody,                // (inputEl, node) => object | null  PUT body、null=バリデーション失敗
  successToast,             // (inputEl, updatedNode) => string  成功時の status bar 文言
}) {
  let editingId = null;
  const $       = (id_) => document.getElementById(id_);
  const $modal  = () => $(modalId);
  const $input  = () => $(inputId);

  function open(node) {
    if (!node) return;
    editingId = node.id;
    initInput(node, $input());
    $modal().classList.add('open');
    setTimeout(() => $input().focus(), 0);
  }

  function close() {
    $modal()?.classList.remove('open');
    editingId = null;
  }

  async function save() {
    if (!editingId) { close(); return; }
    const id_  = editingId;
    const node = graph.nodes[id_];
    const body = buildBody($input(), node);
    if (!body) return; // バリデーション失敗時はモーダルを閉じない
    const r = await fetch('/api/graph/node/' + id_, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    const n = await r.json();
    if (n.error) { st('エラー: ' + n.error); return; }
    const prevDef = graph.nodes[id_]?._def;
    graph.nodes[id_] = n;
    // _def は label 編集を跨いで保持する。「シンボル名で追加 → 後で式に編集」
    // 運用で sync 対象を最初の解決結果に固定でき、heuristic の誤爆も回避できる。
    if (prevDef !== undefined) graph.nodes[id_]._def = prevDef;
    close();
    renderCurrent();
    if (typeof refreshGraphDecorations === 'function') refreshGraphDecorations();
    st(successToast($input(), n));
  }

  function init() {
    $(okId).onclick = save;
    $(cancelId).onclick = close;
    $modal().addEventListener('click', (e) => {
      if (e.target === $modal()) close();
    });
    $input().addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      const submit = enterSubmits
        ? e.key === 'Enter'
        : (e.ctrlKey || e.metaKey) && e.key === 'Enter';
      if (submit) { e.preventDefault(); save(); }
    });
  }

  return { open, close, init };
}

// ノードラベル編集（F2 / 右クリック「名前を変更」から）
const nodeLabelEditor = createNodeFieldModal({
  modalId: 'node-label-modal',
  inputId: 'node-label-modal-input',
  okId:    'node-label-modal-ok',
  cancelId:'node-label-modal-cancel',
  enterSubmits: true,
  initInput: (node, inp) => {
    const m = node.match || {};
    inp.value = node.label || (m.text || '').trim() || labelFrom(m);
    setTimeout(() => inp.select(), 0);
  },
  buildBody: (inp, node) => {
    const m = node?.match || {};
    const original = node?.label || (m.text || '').trim() || labelFrom(m);
    return { label: inp.value.trim() || original };
  },
  successToast: () => 'ラベル保存',
});

// ノードメモ編集（右クリック「メモを編集 / 追加」から）
const nodeMemoEditor = createNodeFieldModal({
  modalId: 'node-memo-modal',
  inputId: 'node-memo-modal-ta',
  okId:    'node-memo-modal-ok',
  cancelId:'node-memo-modal-cancel',
  enterSubmits: false,  // textarea: Enter は改行用、Ctrl+Enter で保存
  initInput: (node, ta) => {
    const title = document.getElementById('node-memo-modal-title');
    if (title) title.textContent = (node.memo && node.memo.trim()) ? 'メモを編集' : 'メモを追加';
    ta.value = node.memo || '';
    setTimeout(() => ta.setSelectionRange(ta.value.length, ta.value.length), 0);
  },
  buildBody: (ta) => ({ memo: ta.value }),
  successToast: () => 'メモ保存',
});

// ノード行番号編集（右クリック「行番号を変更」から）
const nodeLineEditor = createNodeFieldModal({
  modalId: 'node-line-modal',
  inputId: 'node-line-modal-input',
  okId:    'node-line-modal-ok',
  cancelId:'node-line-modal-cancel',
  enterSubmits: true,
  initInput: (node, inp) => {
    const m = node.match || {};
    const fileE = document.getElementById('node-line-modal-file');
    inp.value = String(m.line || 1);
    if (fileE) fileE.textContent = m.file || '';
    setTimeout(() => inp.select(), 0);
  },
  buildBody: (inp) => {
    const line = parseInt(inp.value.trim(), 10);
    if (!Number.isInteger(line) || line < 1) {
      st('1 以上の整数を入力してください');
      return null;
    }
    return { line };
  },
  successToast: (inp) => '行番号を ' + parseInt(inp.value.trim(), 10) + ' に変更しました',
});

const BADGE_COLORS = [
  { color: "", label: "なし" },
  { color: "#e05252", label: "赤" },
  { color: "#e09a30", label: "橙" },
  { color: "#c8c825", label: "黄" },
  { color: "#4caf50", label: "緑" },
  { color: "#4a9edd", label: "青" },
  { color: "#9c6fe4", label: "紫" },
  { color: "#888", label: "灰" },
];

// ノードバッジ編集（右クリック「バッジ」から）
const nodeBadgeEditor = createNodeFieldModal({
  modalId: 'node-badge-modal',
  inputId: 'node-badge-modal-input',
  okId:    'node-badge-modal-ok',
  cancelId:'node-badge-modal-cancel',
  enterSubmits: true,
  initInput: (node, inp) => {
    inp.value = node.badge_text || '';
    const wrap = document.getElementById('node-badge-swatches');
    wrap.innerHTML = BADGE_COLORS.map(
      (b) =>
        `<span class="badge-swatch${(node.badge_color || '') === b.color ? ' sel' : ''}" data-color="${esc(b.color)}" title="${b.label}"
        style="background:${b.color || 'transparent'};${!b.color ? 'border:1px dashed #555;' : ''}">${!b.color ? '✕' : ''}</span>`,
    ).join('');
  },
  buildBody: (inp, node) => {
    const sel = document.querySelector('#node-badge-swatches .badge-swatch.sel');
    // パレットに無い色 (API 経由で設定可能) はどのスウォッチも選択されない。
    // その状態の保存でテキストだけ直したいときに色まで消さないよう、元の値へ倒す。
    return { badge_color: sel ? sel.dataset.color : (node.badge_color || ''), badge_text: inp.value.trim() };
  },
  successToast: () => 'バッジ保存',
});

// F2 / 右クリック「名前を変更」のエントリポイント。lbl/m は呼び出し側の形を揃えるためだけに受ける。
function startNodeLabelEdit(lbl, node, m) {
  nodeLabelEditor.open(node);
}

let _nodeCtxTarget = null;
function showNodeLabelCtxMenu(lbl, node, m, x, y) {
  _nodeCtxTarget = { lbl, node, m };
  _treeTabCtxTarget = null;
  _setCtxClearTreeVisible(false);
  // メモ項目のラベルをノード状態に応じて切替（追加 / 編集）
  const memoItem = document.getElementById("node-ctx-memo");
  if (memoItem) memoItem.textContent = (node.memo && node.memo.trim()) ? "メモを編集" : "メモを追加";
  _openNodeCtxMenuAt(x, y);
}

function hideNodeCtxMenu() {
  document.getElementById("node-ctx-menu")?.classList.remove("open");
  _nodeCtxTarget = null;
  _treeTabCtxTarget = null;
}

function initNodeCtxMenu() {
  document.getElementById("node-ctx-rename").onclick = () => {
    if (_nodeCtxTarget) {
      const { node } = _nodeCtxTarget;
      hideNodeCtxMenu();
      nodeLabelEditor.open(node);
    } else if (_treeTabCtxTarget) {
      const { tab, treeId, currentName } = _treeTabCtxTarget;
      hideNodeCtxMenu();
      startTabRename(tab, treeId, currentName);
    }
  };
  document.getElementById("node-ctx-clear-tree").onclick = async () => {
    if (!_treeTabCtxTarget) return;
    const { treeId } = _treeTabCtxTarget;
    hideNodeCtxMenu();
    // 消去は「今のツリー」に効くので、別タブを右クリックしていたら先に切り替える
    await switchTree(treeId);
    clearGraph();
  };
  document.getElementById("node-ctx-memo").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    nodeMemoEditor.open(node);
  };
  document.getElementById("node-ctx-line").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    nodeLineEditor.open(node);
  };
  // 行がずれたノードを直す手段。行番号を打ち込むより、目的の行へ普通に移動して
  // カーソルを置くほうが速く、距離にも依存しない（関数ごと 200 行動いた場合でも同じ操作）。
  // 右クリックは skipOpen で選択するのでエディタのカーソルは動かない。
  document.getElementById("node-ctx-move-cursor").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    moveNodeToCursorLine(node);
  };
  document.getElementById("node-ctx-badge").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    nodeBadgeEditor.open(node);
  };
  document.getElementById("node-ctx-expand").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    openExpandModal(node);
  };
  document.getElementById("node-ctx-sync").onclick = () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    openSyncModal(node);
  };
  document.getElementById("node-ctx-duplicate").onclick = async () => {
    if (!_nodeCtxTarget) return;
    const { node } = _nodeCtxTarget;
    hideNodeCtxMenu();
    await duplicateNode(node.id);
  };
  document.addEventListener("mousedown", (e) => {
    if (!document.getElementById("node-ctx-menu")?.contains(e.target)) hideNodeCtxMenu();
  }, true);

  // 各フィールドモーダルの DOM 配線（OK / キャンセル / Esc / Enter / モーダル外クリック）
  nodeLabelEditor.init();
  nodeMemoEditor.init();
  nodeLineEditor.init();
  nodeBadgeEditor.init();

  // バッジ: スウォッチは開くたびに作り直すので、選択は親要素で委譲する。
  // mousedown を止めるのは、クリックで input からフォーカスが抜けると
  // ファクトリの Escape / Enter (input にぶら下がっている) が効かなくなるため。
  document.getElementById("node-badge-swatches").addEventListener("mousedown", (e) => {
    if (e.target.closest(".badge-swatch")) e.preventDefault();
  });
  document.getElementById("node-badge-swatches").addEventListener("click", (e) => {
    const sw = e.target.closest(".badge-swatch");
    if (!sw) return;
    document.querySelectorAll("#node-badge-swatches .badge-swatch").forEach((s) => s.classList.remove("sel"));
    sw.classList.add("sel");
  });

  // Sync 上書きモーダル
  document.getElementById("node-sync-pick").onclick = () => {
    const file = tabs?.[activeTabIdx]?.file;
    const line = monacoEditor?.getPosition()?.lineNumber;
    if (!file || !line) {
      st("エディタにカーソル位置が無い");
      return;
    }
    id("node-sync-file").value = file;
    id("node-sync-line").value = String(line);
  };
  document.getElementById("node-sync-ok").onclick = () => {
    if (!_syncModalNodeId || !graph.nodes[_syncModalNodeId]) { closeSyncModal(); return; }
    const file = id("node-sync-file").value.trim();
    const line = parseInt(id("node-sync-line").value, 10);
    if (!file || !Number.isInteger(line) || line < 1) {
      st("ファイルと 1 以上の行番号を入力してください");
      return;
    }
    _saveDefOverride(_syncModalNodeId, { def_override: { file, line } }, "Sync 上書き保存");
    closeSyncModal();
  };
  document.getElementById("node-sync-clear").onclick = () => {
    if (!_syncModalNodeId || !graph.nodes[_syncModalNodeId]) { closeSyncModal(); return; }
    _saveDefOverride(_syncModalNodeId, { clear_def_override: true }, "Sync 上書き解除");
    closeSyncModal();
  };
  document.getElementById("node-sync-cancel").onclick = closeSyncModal;
  document.getElementById("node-sync-modal").addEventListener("click", (e) => {
    if (e.target === document.getElementById("node-sync-modal")) closeSyncModal();
  });
  document.getElementById("node-sync-modal").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeSyncModal(); }
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); document.getElementById("node-sync-ok").click(); }
  });

  // 展開モーダル
  document.getElementById("node-expand-run").onclick = doExpand;
  document.getElementById("node-expand-cancel").onclick = closeExpandModal;
  document.getElementById("node-expand-modal").addEventListener("click", (e) => {
    if (e.target === document.getElementById("node-expand-modal")) closeExpandModal();
  });
  document.getElementById("node-expand-modal").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeExpandModal(); }
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); doExpand(); }
  });
}

async function duplicateNode(nodeId) {
  const node = graph.nodes[nodeId];
  if (!node) return;
  const parentId = findParent(nodeId, graph.nodes);
  const newId = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16))).map(b => b.toString(16).padStart(2,'0')).join('');
  const r = await fetch("/api/graph/node", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      match: { ...(node.match || {}), id: newId },
      parent_id: parentId || "",
      edge_label: "ref",
      label: node.label || "",
    }),
  });
  const d = await r.json();
  if (d.error) { st("エラー: " + d.error); return; }
  graph.nodes[d.node.id] = d.node;
  if (d.edge) graph.edges.push(d.edge);
  if (node.memo) {
    await fetch("/api/graph/node/" + d.node.id, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memo: node.memo }),
    });
    graph.nodes[d.node.id].memo = node.memo;
  }
  if (parentId && graph.nodes[parentId]) {
    const children = graph.nodes[parentId].children || [];
    const idx = children.indexOf(nodeId);
    children.splice(idx + 1, 0, d.node.id);
    await saveChildrenOrder(parentId, children, { skipRender: true });
  } else {
    const hp = new Set();
    Object.values(graph.nodes).forEach(n => (n.children || []).forEach(c => hp.add(c)));
    const order = (graph._rootOrder || []).filter(id => graph.nodes[id] && !hp.has(id));
    const idx = order.indexOf(nodeId);
    order.splice(idx + 1, 0, d.node.id);
    graph._rootOrder = order;
    await saveRootOrder(order, { skipRender: true });
  }
  selNode = d.node.id;
  renderCurrent();
  selectNode(d.node.id);
  st("ノードを複製しました");
}

function triggerRenameSelectedNode() {
  if (!selNode) return;
  const row = document.querySelector(`.node-row[data-id="${selNode}"]`);
  if (!row) return;
  const lbl = row.querySelector(".node-label");
  if (!lbl) return;
  const node = graph.nodes[selNode];
  if (!node) return;
  const m = node.match || {};
  startNodeLabelEdit(lbl, node, m);
}

function attachLabelInlineEdit(lbl, node, m) {
  lbl.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    selectNode(node.id, { skipOpen: true });
    showNodeLabelCtxMenu(lbl, node, m, e.clientX, e.clientY);
  };
}

function attachRowCtxMenu(row, lbl, node, m) {
  row.oncontextmenu = (e) => {
    if (e.target === lbl || lbl.contains(e.target)) return; // lbl 側のハンドラに任せる
    e.preventDefault();
    e.stopPropagation();
    selectNode(node.id, { skipOpen: true });
    showNodeLabelCtxMenu(lbl, node, m, e.clientX, e.clientY);
  };
}

function attachNodeDragDrop(row, wrap, node) {
  row.draggable = true;
  row.ondragstart = (e) => {
    dragNodeId = node.id;
    row.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    id("drop-root").style.display = "";
    row._dragSeq = ++dragSeq;
  };
  row.ondragend = (e) => {
    if (row._dragSeq !== dragSeq) return;
    row.classList.remove("dragging");
    id("drop-root").style.display = "none";
    const insertBefore = !dropHandled
      ? document.querySelector(".node.insert-before")
      : null;
    const insertAfter = !dropHandled
      ? document.querySelector(".node.insert-after")
      : null;
    document
      .querySelectorAll(".node-row.drag-over,.node-row.indent-target")
      .forEach((el) => {
        el.classList.remove("drag-over", "indent-target");
      });
    document
      .querySelectorAll(".node.insert-before,.node.insert-after")
      .forEach((el) => {
        el.classList.remove("insert-before", "insert-after");
      });
    document
      .querySelectorAll(".tree-tab.drag-target")
      .forEach((el) => el.classList.remove("drag-target"));
    if (!dropHandled && e.dataTransfer.dropEffect !== "none") {
      const targetWrap = insertBefore || insertAfter;
      if (
        targetWrap &&
        targetWrap.dataset.id &&
        targetWrap.dataset.id !== node.id
      ) {
        reorderNode(
          node.id,
          targetWrap.dataset.id,
          insertBefore ? "before" : "after",
        );
      }
    }
    dropHandled = false;
    dragNodeId = null;
  };
  row.ondragover = (e) => {
    if (!dragNodeId || dragNodeId === node.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    document
      .querySelectorAll(".node-row.drag-over")
      .forEach((el) => el.classList.remove("drag-over"));
    document
      .querySelectorAll(".node.insert-before,.node.insert-after")
      .forEach((el) => {
        el.classList.remove("insert-before", "insert-after");
      });
    const rect = row.getBoundingClientRect();
    const ratio = (e.clientY - rect.top) / rect.height;
    if (ratio < 0.3) wrap.classList.add("insert-before");
    else if (ratio > 0.7) wrap.classList.add("insert-after");
    else row.classList.add("drag-over");
  };
  row.ondragleave = (e) => {
    if (!row.contains(e.relatedTarget)) row.classList.remove("drag-over");
  };
  row.ondrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    row.classList.remove("drag-over");
    const isBefore = wrap.classList.contains("insert-before");
    const isAfter = wrap.classList.contains("insert-after");
    wrap.classList.remove("insert-before", "insert-after");
    if (!dragNodeId || dragNodeId === node.id) return;
    const movedId = dragNodeId;
    dropHandled = true;
    if (isBefore || isAfter) {
      reorderNode(movedId, node.id, isBefore ? "before" : "after");
    } else {
      if (clientIsDescendant(node.id, movedId, graph.nodes)) {
        st("循環参照になるため移動できません");
        dropHandled = false;
        return;
      }
      reparent(movedId, node.id);
    }
  };
}

function makeNodeEl(node, depth, visited = new Set(), parentDir, prevSiblingDir) {
  if (visited.has(node.id) || depth > 30) return document.createElement("div");
  visited.add(node.id);
  const m = node.match || {};
  const children = (node.children || [])
    .map((cid) => graph.nodes[cid])
    .filter(Boolean);

  const wrap = document.createElement("div");
  wrap.className = `node depth-${Math.min(depth, 4)}`;
  wrap.dataset.id = node.id;
  // 帯: 親と同じディレクトリなら同じ色で継ぎ目なく続く。違えば親の面の中に
  // 別の色の面が現れ、そこが境目になる。名前は境目にだけ書く。
  const dir = nodeDir(m.file || "", graph.root_dir);
  wrap.classList.add("band-" + (_bandIndex.get(dir) ?? 0));
  // 親と違うディレクトリなら自分の面 (右端を内側へ寄せる)。その面の名前は
  // 直前の兄弟が同じディレクトリでないときだけ出す: 同じディレクトリの兄弟は
  // 一続きの面で、名前を行ごとに繰り返すと何も伝えずに幅を食う
  const ownBand = parentDir === undefined || dir !== parentDir;
  const bandStart = ownBand && dir !== prevSiblingDir;
  if (ownBand) wrap.classList.add("band-own");
  if (bandStart) wrap.classList.add("band-start");

  const isCollapsed = children.length > 0 && node.expanded === false;
  const row = document.createElement("div");
  row.className = "node-row"
    + (selNode === node.id ? " sel" : "")
    + (isCollapsed ? " collapsed" : "");
  row.dataset.id = node.id;
  row.dataset.depth = depth;

  const tog = document.createElement("div");
  tog.className = "tog" + (isCollapsed ? " collapsed" : "");
  tog.textContent = children.length
    ? isCollapsed
      ? "▶"
      : "▼"
    : " ";

  const { body, lbl } = makeNodeBody(node, m);
  lbl.addEventListener("mouseenter", (e) => { if (!e.buttons) scheduleNodePreview(lbl, node); });
  lbl.addEventListener("mouseleave", leaveNodePreview);
  lbl.addEventListener("mousedown", hideNodePreview);
  row.appendChild(tog);
  row.appendChild(body);

  const handle = document.createElement("div");
  handle.className = "indent-handle";
  handle.textContent = "⠿";
  handle.title = "左右にドラッグしてレベル変更";
  attachIndentDrag(handle, row, node.id, depth);

  const delBtn = document.createElement("button");
  delBtn.className = "node-del";
  delBtn.textContent = "×";
  delBtn.title = "削除";
  delBtn.onclick = (e) => {
    e.stopPropagation();
    removeNode(node.id);
  };

  row.insertBefore(handle, row.firstChild);
  if (node.badge_color) {
    const badge = document.createElement("span");
    badge.className = "node-badge";
    badge.style.background = node.badge_color;
    badge.textContent = node.badge_text || "";
    row.appendChild(badge);
  }
  if (node.memo) {
    const memoIcon = document.createElement("span");
    memoIcon.className = "node-memo-dot codicon codicon-comment";
    // ツールチップはアイコン上のホバー時だけ表示（行全体ではなくピンポイント）
    memoIcon.addEventListener("mouseenter", (e) => showMemoTip(e, node));
    memoIcon.addEventListener("mousemove",  (e) => moveMemoTip(e));
    memoIcon.addEventListener("mouseleave", hideMemoTip);
    row.appendChild(memoIcon);
  }
  if (isCollapsed) {
    const total = countDescendants(node.id);
    const cnt = document.createElement("span");
    cnt.className = "node-collapsed-count";
    cnt.textContent = total;
    cnt.title = `${total} 個の子孫を含む (折り畳み中)`;
    row.appendChild(cnt);
  }
  row.appendChild(delBtn);
  row.onclick = (e) => {
    e.stopPropagation();
    selectNode(node.id);
    document.getElementById("tree")?.focus({ preventScroll: true });
  };
  tog.onclick = (e) => {
    e.stopPropagation();
    toggleNode(node.id);
  };
  attachLabelInlineEdit(lbl, node, m);
  attachRowCtxMenu(row, lbl, node, m);
  attachNodeDragDrop(row, wrap, node);

  wrap.appendChild(row);
  if (bandStart) {
    // 帯の名前は面の最初の行のカードの右隣、同じ段に置く。上に見出し行を挟むと
    // 別ディレクトリの葉が並ぶルートで行ごとに 1 行増えて間延びし、行の中に入れると
    // ノードのタグに見え、左に置くと字下げ (= 深さ) がずれる
    const tag = document.createElement("span");
    tag.className = "band-label";
    tag.textContent = bandLabel(dir, parentDir);
    tag.title = dir || "(root)";
    wrap.appendChild(tag);
  }
  if (node.memo && showTreeMemos) {
    const memoInline = document.createElement("div");
    memoInline.className = "node-memo-inline";
    memoInline.textContent = node.memo;
    wrap.appendChild(memoInline);
  }
  // この関数の中に置かれた行メモ。ノードのメモ (説明) と違って独立した項目なので常に出す
  const lineMemos = _treeMemoByNode.get(node.id);
  if (lineMemos && lineMemos.length) {
    const list = document.createElement("div");
    list.className = "node-line-memos";
    lineMemos.forEach((m) => list.appendChild(makeTreeMemoRow(m)));
    wrap.appendChild(list);
  }
  if (children.length && node.expanded !== false) {
    const ch = document.createElement("div");
    ch.className = "children";
    let prev;
    children.forEach((c) => {
      ch.appendChild(makeNodeEl(c, depth + 1, new Set(visited), dir, prev));
      prev = nodeDir(c.match?.file || "", graph.root_dir);
    });
    wrap.appendChild(ch);
  }
  return wrap;
}

function selectNode(id_, opts) {
  selNode = id_;
  document.querySelectorAll(".node-row").forEach((el) => {
    el.classList.toggle("sel", el.dataset.id === id_);
  });
  // 選択ノードの補助線強調: 以前のハイライトをクリアして付け直す
  document
    .querySelectorAll(".children.guide-sel")
    .forEach((el) => el.classList.remove("guide-sel"));
  if (id_) {
    const wrap = document.querySelector(`.node[data-id="${id_}"]`);
    if (wrap) {
      // 選択ノードから子へ伸びる縦線
      const childrenEl = wrap.querySelector(":scope > .children");
      if (childrenEl) childrenEl.classList.add("guide-sel");
      // 選択ノードが属する親の縦線
      const parentChildren = wrap.parentElement?.closest(".children");
      if (parentChildren) parentChildren.classList.add("guide-sel");
    }
  }
  const n = graph.nodes[id_];
  // opts.skipOpen=true の場合はファイルを開かない（右クリック経路でのエディタ誤起動を防止）
  if (!opts?.skipOpen && n && n.match && n.match.file) openPeekPermanent(n.match.file, n.match.line);
}

function findParent(nodeId, nodes) {
  for (const n of Object.values(nodes)) {
    if ((n.children || []).includes(nodeId)) return n.id;
  }
  return "";
}

// 子孫総数を返す (折り畳み時の「隠れているノード数」表示用)。
// visited は循環参照の保険。
function countDescendants(nodeId) {
  let count = 0;
  const visited = new Set();
  function walk(id) {
    if (visited.has(id)) return;
    visited.add(id);
    const n = graph.nodes[id];
    if (!n) return;
    for (const cid of n.children || []) {
      count++;
      walk(cid);
    }
  }
  walk(nodeId);
  return count;
}

function findGrandparent(nodeId, nodes) {
  return findParent(findParent(nodeId, nodes), nodes);
}

function clientIsDescendant(ancestorId, nodeId, nodes) {
  if (!ancestorId || !nodeId) return false;
  const visited = new Set();
  function check(id) {
    if (visited.has(id)) return false;
    visited.add(id);
    const n = nodes[id];
    if (!n) return false;
    const children = n.children || [];
    if (children.includes(ancestorId)) return true;
    return children.some((c) => check(c));
  }
  return check(nodeId);
}

function getNodeSiblings(nodeId, nodes, rootOrder) {
  const parentId = findParent(nodeId, nodes);
  if (parentId) return nodes[parentId]?.children || [];
  const hasParent = new Set();
  Object.values(nodes).forEach((n) =>
    (n.children || []).forEach((c) => hasParent.add(c)),
  );
  const rootIds = Object.values(nodes)
    .filter((n) => !hasParent.has(n.id))
    .map((n) => n.id);
  const existing = (rootOrder || []).filter((id) => nodes[id]);
  const missing = rootIds.filter((id) => !existing.includes(id));
  return [...existing, ...missing];
}

async function moveNodeUp() {
  if (!selNode) return;
  const siblings = getNodeSiblings(selNode, graph.nodes, graph._rootOrder);
  const idx = siblings.indexOf(selNode);
  if (idx <= 0) return;
  await reorderNode(selNode, siblings[idx - 1], "before", true);
}

async function moveNodeDown() {
  if (!selNode) return;
  const siblings = getNodeSiblings(selNode, graph.nodes, graph._rootOrder);
  const idx = siblings.indexOf(selNode);
  if (idx < 0 || idx >= siblings.length - 1) return;
  await reorderNode(selNode, siblings[idx + 1], "after", true);
}

async function moveNodeLevelUp() {
  if (!selNode) return;
  const parentId = findParent(selNode, graph.nodes);
  if (!parentId) return;
  const grandparentId = findParent(parentId, graph.nodes);
  await reparent(selNode, grandparentId);
  // reparent はノードを新親の子リストの末尾に追加してしまうので、
  // 元の親の直後に移動し直す（ユーザの視覚的位置を保つ）。
  // root 昇格 (grandparentId === null) も reorderNode 内で _rootOrder 経由で扱える。
  await reorderNode(selNode, parentId, "after", true);
}

async function moveNodeLevelDown() {
  if (!selNode) return;
  const siblings = getNodeSiblings(selNode, graph.nodes, graph._rootOrder);
  const idx = siblings.indexOf(selNode);
  if (idx <= 0) return;
  const prevSibId = siblings[idx - 1];
  if (clientIsDescendant(selNode, prevSibId, graph.nodes)) return;
  await reparent(selNode, prevSibId);
}

async function reorderNode(nodeId, refNodeId, position, reorderOnly = false) {
  const parentId = findParent(refNodeId, graph.nodes);
  const nodeParentId = findParent(nodeId, graph.nodes);

  if (parentId !== nodeParentId) {
    if (reorderOnly) return;
    if (clientIsDescendant(parentId, nodeId, graph.nodes)) {
      st("循環参照になるため移動できません");
      return;
    }
    await reparent(nodeId, parentId);
    const parent = graph.nodes[parentId];
    if (!parent) return;
    const children = parent.children || [];
    const fromIdx = children.indexOf(nodeId);
    let toIdx = children.indexOf(refNodeId);
    if (fromIdx === -1 || toIdx === -1) return;
    children.splice(fromIdx, 1);
    toIdx = children.indexOf(refNodeId);
    children.splice(position === "before" ? toIdx : toIdx + 1, 0, nodeId);
    await saveChildrenOrder(parentId, children);
    return;
  }

  const parent = parentId ? graph.nodes[parentId] : null;
  const siblings = parent
    ? parent.children || []
    : (() => {
        const hasParent = new Set();
        Object.values(graph.nodes).forEach((n) =>
          (n.children || []).forEach((c) => hasParent.add(c)),
        );
        const rootIds = Object.values(graph.nodes)
          .filter((n) => !hasParent.has(n.id))
          .map((n) => n.id);
        const existing = (graph._rootOrder || []).filter(
          (id) => graph.nodes[id],
        );
        const missing = rootIds.filter((id) => !existing.includes(id));
        return [...existing, ...missing];
      })();

  const arr = [...siblings];
  const fromIdx = arr.indexOf(nodeId);
  if (fromIdx === -1) return;
  arr.splice(fromIdx, 1);
  let toIdx = arr.indexOf(refNodeId);
  if (toIdx === -1) return;
  arr.splice(position === "before" ? toIdx : toIdx + 1, 0, nodeId);

  if (parent) {
    parent.children = arr;
    await saveChildrenOrder(parentId, arr);
  } else {
    graph._rootOrder = arr;
    await saveRootOrder(arr);
  }
}

async function saveChildrenOrder(parentId, children, { skipRender = false } = {}) {
  const r = await fetch("/api/graph/node/" + parentId, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ children }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  graph.nodes[parentId].children = children;
  if (!skipRender) renderCurrent();
  stGraph();
}

async function saveRootOrder(order, { skipRender = false } = {}) {
  await fetch("/api/graph/rootorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order }),
  });
  if (!skipRender) renderCurrent();
}

async function reparent(nodeId, newParentId) {
  const r = await fetch("/api/graph/reparent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      node_id: nodeId,
      new_parent_id: newParentId,
      edge_label: "ref",
    }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  applyGraphResponse(d);
  stGraph();
}

async function moveNodeToTree(nodeId, targetTreeId, targetTreeName) {
  const r = await fetch("/api/graph/tree/move-node", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ node_id: nodeId, target_tree_id: targetTreeId }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  applyGraphResponse(d);
  stGraph();
  st(`「${targetTreeName}」へ移動しました`);
}

async function toggleNode(id_) {
  const n = graph.nodes[id_];
  if (!n) return;
  const expanded = n.expanded === false ? true : false;
  await fetch("/api/graph/node/" + id_, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ expanded }),
  });
  n.expanded = expanded;
  renderCurrent();
}

// ===== DETAIL =====

// Sync 上書きの保存・解除。保存後は _def キャッシュを捨てて装飾を再描画する。
async function _saveDefOverride(nodeId, payload, statusMsg) {
  if (!nodeId) return;
  const r = await fetch("/api/graph/node/" + nodeId, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const n = await r.json();
  if (n.error) {
    st("エラー: " + n.error);
    return;
  }
  // _def は resolveNodeDef 用の transient キャッシュ。next refresh で再評価させる。
  delete n._def;
  graph.nodes[nodeId] = n;
  renderCurrent();
  if (typeof refreshGraphDecorations === "function") refreshGraphDecorations();
  st(statusMsg);
}

let _syncModalNodeId = null;
function openSyncModal(node) {
  if (!node) return;
  _syncModalNodeId = node.id;
  const ov = node.def_override || {};
  id("node-sync-file").value = ov.file || "";
  id("node-sync-line").value = ov.line || "";
  id("node-sync-modal").classList.add("open");
  setTimeout(() => id("node-sync-file").focus(), 0);
}
function closeSyncModal() {
  id("node-sync-modal")?.classList.remove("open");
  _syncModalNodeId = null;
}

let _expandModalNodeId = null;
function openExpandModal(node) {
  if (!node) return;
  _expandModalNodeId = node.id;
  id("expand-q").value = extractSym((node.match || {}).text || "");
  id("expand-lbl").value = "ref";
  id("expand-glob").value = "";
  id("node-expand-modal").classList.add("open");
  setTimeout(() => id("expand-q").focus(), 0);
}
function closeExpandModal() {
  id("node-expand-modal")?.classList.remove("open");
  _expandModalNodeId = null;
}

async function removeNode(nid) {
  await fetch("/api/graph/node/" + nid, { method: "DELETE" });
  delete graph.nodes[nid];
  graph.edges = (graph.edges || []).filter(
    (e) => e.from !== nid && e.to !== nid,
  );
  for (const n of Object.values(graph.nodes))
    n.children = (n.children || []).filter((c) => c !== nid);
  if (selNode === nid) {
    selNode = null;
  }
  renderCurrent();
  stGraph();
  refreshGraphDecorations();
}

async function deleteNode() {
  if (!selNode) return;
  if (!await showConfirm("削除しますか？", { danger: true })) return;
  await removeNode(selNode);
}

// ===== ADD TO GRAPH =====
async function addToGraph(match, parentId, edgeLabel, label) {
  const r = await fetch("/api/graph/node", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      match,
      parent_id: parentId || "",
      edge_label: edgeLabel || "ref",
      label: label || "",
    }),
  });
  const d = await r.json();
  if (d.error) {
    st("エラー:" + d.error);
    return;
  }
  graph.nodes[d.node.id] = d.node;
  if (d.edge) graph.edges.push(d.edge);
  if (parentId && graph.nodes[parentId]) {
    const p = graph.nodes[parentId];
    p.children = p.children || [];
    if (!p.children.includes(d.node.id)) p.children.push(d.node.id);
  } else if (!parentId) {
    // ルートノードとして追加された場合、既存ルートノードを含む完全な順序リストを再構築して末尾に追加
    const hp = new Set();
    Object.values(graph.nodes).forEach((n) =>
      (n.children || []).forEach((c) => hp.add(c)),
    );
    const ordered = (graph._rootOrder || []).filter(
      (id) => graph.nodes[id] && !hp.has(id),
    );
    const unordered = Object.values(graph.nodes)
      .filter((n) => !hp.has(n.id) && !ordered.includes(n.id))
      .map((n) => n.id);
    const full = [...ordered, ...unordered];
    if (!full.includes(d.node.id)) full.push(d.node.id);
    graph._rootOrder = full;
    await saveRootOrder(graph._rootOrder);
  }
  renderCurrent();
  selectNode(d.node.id, { skipOpen: true }); // 選択ハイライトのみ。ファイルは開かない
  stGraph();
  refreshGraphDecorations();
  pulseNodesTab();
}

// ===== CLEAR =====
async function clearGraph() {
  if (!await showConfirm("このツリーのノードを全消去しますか？", { danger: true })) return;
  const r = await fetch("/api/graph", { method: "DELETE" });
  const d = await r.json();
  if (d.error) {
    st("エラー: " + d.error);
    return;
  }
  selNode = null;
  applyGraphResponse(d);
}

// ===== EXPAND =====
async function doExpand() {
  const nodeId = _expandModalNodeId;
  if (!nodeId || !graph.nodes[nodeId]) {
    closeExpandModal();
    return;
  }
  const q = id("expand-q").value.trim();
  if (!q) return;
  const lbl = id("expand-lbl").value.trim() || "ref";
  const glob = id("expand-glob").value.trim();
  const dir = id("dir").value.trim();
  const stopBusy = stBusy("展開中...");
  try {
    const r = await fetch("/api/graph/expand", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        node_id: nodeId,
        query: q,
        dir,
        edge_label: lbl,
        glob,
      }),
    });
    const d = await r.json();
    stopBusy();
    if (d.error) {
      st("エラー: " + d.error);
      return;
    }
    (d.new_nodes || []).forEach((n) => {
      graph.nodes[n.id] = n;
    });
    (d.new_edges || []).forEach((e) => {
      graph.edges.push(e);
    });
    if (graph.nodes[nodeId]) {
      graph.nodes[nodeId].children = graph.nodes[nodeId].children || [];
      (d.new_nodes || []).forEach((n) => {
        if (!graph.nodes[nodeId].children.includes(n.id))
          graph.nodes[nodeId].children.push(n.id);
      });
    }
    closeExpandModal();
    renderCurrent();
    stGraph();
    st(`展開: ${(d.new_nodes || []).length}件追加`);
  } catch (e) {
    stopBusy();
    st("展開エラー: " + e.message);
  }
}

// ===== EXPORT =====
function exportGraphPNG() {
  const svgEl = id("graph-view")?.querySelector("svg");
  if (!svgEl) {
    st("グラフビューを開いてください");
    return;
  }
  const PAD = 20;
  let bbox;
  try { bbox = svgEl.getBBox(); } catch(_) { bbox = null; }
  const W = bbox ? Math.ceil(bbox.width  + PAD * 2) : (svgEl.getAttribute("width")  || 800);
  const H = bbox ? Math.ceil(bbox.height + PAD * 2) : (svgEl.getAttribute("height") || 600);
  const ox = bbox ? bbox.x - PAD : 0;
  const oy = bbox ? bbox.y - PAD : 0;

  // コンテンツ全体が収まるよう viewBox を上書きしたクローンを使う
  const clone = svgEl.cloneNode(true);
  clone.setAttribute("width",  W);
  clone.setAttribute("height", H);
  clone.setAttribute("viewBox", `${ox} ${oy} ${W} ${H}`);

  const xml = new XMLSerializer().serializeToString(clone);
  const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const SCALE = 2;
    const canvas = document.createElement("canvas");
    canvas.width = W * SCALE;
    canvas.height = H * SCALE;
    const ctx = canvas.getContext("2d");
    ctx.scale(SCALE, SCALE);
    ctx.fillStyle = "#1e1e1e";
    ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0, W, H);
    URL.revokeObjectURL(url);
    const a = document.createElement("a");
    a.download = "grepnavi-graph.png";
    a.href = canvas.toDataURL("image/png");
    a.click();
    st("PNG 保存しました");
  };
  img.onerror = () => {
    URL.revokeObjectURL(url);
    st("PNG 生成失敗");
  };
  img.src = url;
}

function exportGraphDrawio() {
  const nodeArr = Object.values(graph.nodes);
  if (!nodeArr.length) {
    st("ノードがありません");
    return;
  }

  const depths = computeDepths(graph.nodes, graph.edges);
  const NW = 180,
    NH = 48;

  function xe(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function nid(id) {
    return "n-" + id.replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  const cells = [];

  for (const n of nodeArr) {
    const color = NODE_COLORS[Math.min(depths[n.id] || 0, 4)];
    const matchText = n.label || (n.match?.text || "").trim() || "";
    const fileLine =
      shortPath(n.match?.file || "") +
      (n.match?.line ? ":" + n.match.line : "");
    const label = xe(
      `<b>${matchText}</b><br><font color="#445566">${fileLine}</font>`,
    );
    const x = Math.round((n.gx ?? 0) - NW / 2);
    const y = Math.round((n.gy ?? 0) - NH / 2);
    const tooltip = n.memo ? xe(n.memo) : "";
    cells.push(
      `<mxCell id="${nid(n.id)}" value="${label}" tooltip="${tooltip}" ` +
        `style="rounded=1;whiteSpace=wrap;html=1;fillColor=${color};fillOpacity=13;strokeColor=${color};` +
        `fontColor=#1a1a1a;fontSize=11;fontFamily=Consolas,monospace;align=center;" ` +
        `vertex="1" parent="1">` +
        `<mxGeometry x="${x}" y="${y}" width="${NW}" height="${NH}" as="geometry"/></mxCell>`,
    );

    if (n.memo) {
      const lines = n.memo.split("\n").length;
      const memoH = Math.max(44, lines * 16 + 16);
      cells.push(
        `<mxCell id="${nid(n.id)}-memo" value="${xe(n.memo)}" ` +
          `style="shape=note;whiteSpace=wrap;html=0;backgroundOutline=1;fontSize=11;fontFamily=Consolas,monospace;` +
          `fillColor=#fff9c4;strokeColor=#d6b656;fontColor=#111;align=left;verticalAlign=top;size=12;" ` +
          `vertex="1" parent="1">` +
          `<mxGeometry x="${x - 8}" y="${y + NH}" width="${NW + 16}" height="${memoH}" as="geometry"/></mxCell>`,
      );
    }
  }

  const edgeArr = graph.edges || [];
  edgeArr.forEach((e, i) => {
    const isSeq = e.label === "seq";
    const style = isSeq
      ? "edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=1;exitDx=0;exitDy=0;entryX=0.5;entryY=0;entryDx=0;entryDy=0;dashed=1;strokeColor=#d4875a;endArrow=block;endFill=1;"
      : "edgeStyle=orthogonalEdgeStyle;html=1;exitX=1;exitY=0.5;exitDx=0;exitDy=0;entryX=0;entryY=0.5;entryDx=0;entryDy=0;strokeColor=#666;endArrow=block;endFill=1;";
    const label =
      e.label && e.label !== "ref" && e.label !== "seq" ? xe(e.label) : "";
    cells.push(
      `<mxCell id="e${i}" value="${label}" style="${style}" ` +
        `edge="1" source="${nid(e.from)}" target="${nid(e.to)}" parent="1">` +
        `<mxGeometry relative="1" as="geometry"/></mxCell>`,
    );
  });

  const hasParentSet = new Set(
    edgeArr.filter((e) => e.label !== "seq").map((e) => e.to),
  );
  const rootNodes = nodeArr
    .filter((n) => !hasParentSet.has(n.id))
    .sort((a, b) => (a.gy || 0) - (b.gy || 0));
  for (let i = 0; i < rootNodes.length - 1; i++) {
    const from = rootNodes[i].id,
      to = rootNodes[i + 1].id;
    if (
      !edgeArr.some((e) => e.from === from && e.to === to && e.label === "seq")
    ) {
      cells.push(
        `<mxCell id="aseq${i}" value="" ` +
          `style="edgeStyle=orthogonalEdgeStyle;html=1;exitX=0.5;exitY=1;exitDx=0;exitDy=0;entryX=0.5;entryY=0;entryDx=0;entryDy=0;dashed=1;strokeColor=#d4875a;endArrow=block;endFill=1;" ` +
          `edge="1" source="${nid(from)}" target="${nid(to)}" parent="1">` +
          `<mxGeometry relative="1" as="geometry"/></mxCell>`,
      );
    }
  }

  const xml =
    `<mxfile host="grepnavi"><diagram name="調査グラフ">` +
    `<mxGraphModel grid="0" tooltips="1" connect="1" arrows="1" fold="1" page="0" math="0" shadow="0">` +
    `<root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join("")}</root>` +
    `</mxGraphModel></diagram></mxfile>`;

  const blob = new Blob([xml], { type: "application/xml" });
  const a = document.createElement("a");
  a.download = "grepnavi-graph.drawio";
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  st("draw.io ファイルを保存しました");
}

// ===== INDENT DRAG (レベル変更) =====
function calcDragTarget(nodeId, fromDepth, toDepth) {
  if (toDepth < fromDepth) {
    const stepsUp = fromDepth - toDepth;
    let pid = findParent(nodeId, graph.nodes);
    for (let i = 0; i < stepsUp; i++) {
      const p = findParent(pid, graph.nodes);
      if (p === "" && i < stepsUp - 1) {
        pid = "";
        break;
      }
      pid = p;
    }
    return pid;
  } else {
    const parent = findParent(nodeId, graph.nodes);
    // ルートレベルの兄弟は graph._rootOrder (= 表示順) で並んでいる。
    // Object.values(graph.nodes) のオブジェクト挿入順ではユーザがドラッグや
    // Shift+Alt 系で並べ替えた後の順序と一致しないので、視覚的に隣ではない
    // ノードを「前兄弟」として返してしまっていた。
    const siblings = parent
      ? graph.nodes[parent]?.children || []
      : (() => {
          const hasParent = new Set();
          Object.values(graph.nodes).forEach((n) =>
            (n.children || []).forEach((c) => hasParent.add(c)),
          );
          const rootIds = new Set(
            Object.values(graph.nodes)
              .filter((n) => !hasParent.has(n.id))
              .map((n) => n.id),
          );
          const ordered = (graph._rootOrder || []).filter((id) => rootIds.has(id));
          const missing = [...rootIds].filter((id) => !ordered.includes(id));
          return [...ordered, ...missing];
        })();
    const idx = siblings.indexOf(nodeId);
    if (idx <= 0) return undefined;
    // 多段下げ: 前兄弟 (1 段下げ) からさらに「最後の子」へ降りていくことで、
    // ノードを「視覚的に直前にあった subtree の末尾」に位置させる。
    // children が無いノードに当たったらそこで止める (それ以上深くできない)。
    const stepsDown = toDepth - fromDepth;
    let target = siblings[idx - 1];
    for (let i = 1; i < stepsDown; i++) {
      const children = graph.nodes[target]?.children || [];
      if (!children.length) break;
      target = children[children.length - 1];
    }
    return target;
  }
}

function attachIndentDrag(handle, row, nodeId, depth) {
  const STEP = DRAG_STEP;
  let startX = 0,
    dragging = false;

  // ハンドル操作中に row の HTML5 D&D が起動するとマウスイベントが乗っ取られて
  // mousemove/mouseup が届かなくなるため、dragstart を明示的にキャンセルする
  function preventDragStart(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    startX = e.clientX;
    dragging = true;
    row.addEventListener("dragstart", preventDragStart);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp, { once: true });
  });

  function calcNewDepth(clientX) {
    const dx = clientX - startX;
    const delta = Math.round(dx / STEP);
    return Math.max(0, depth + delta);
  }

  function showDragFeedback(e, newDepth) {
    const badge = id("level-badge");
    badge.style.display = "block";
    badge.style.left = e.clientX + 16 + "px";
    badge.style.top = e.clientY - 24 + "px";
    id("lv-from").textContent = depth;
    id("lv-to").textContent = newDepth;
    const arrow = badge.querySelector(".lv-arrow");
    if (newDepth < depth) {
      badge.className = "up";
      arrow.textContent = "←";
    } else if (newDepth > depth) {
      badge.className = "down";
      arrow.textContent = "→";
    } else {
      badge.className = "same";
      arrow.textContent = "─";
    }

    document
      .querySelectorAll(".node-row.indent-target")
      .forEach((el) => el.classList.remove("indent-target"));
    document
      .querySelectorAll(".node.insert-before,.node.insert-after")
      .forEach((el) => {
        el.classList.remove("insert-before", "insert-after");
      });

    const targetParent =
      newDepth !== depth ? calcDragTarget(nodeId, depth, newDepth) : undefined;
    id("drop-root").classList.toggle("drag-over", targetParent === "");

    const guide = id("indent-guide");
    if (!guide) return;
    const INDENT_W = 24;
    const paneEl = id("pane-tree");
    const paneRect = paneEl.getBoundingClientRect();
    const nodeEl = paneEl.querySelector(`.node-row[data-id="${nodeId}"]`);
    if (nodeEl && newDepth !== depth && targetParent !== undefined) {
      const nodeRect = nodeEl.getBoundingClientRect();
      const currentX = nodeRect.left - paneRect.left;
      const guideX = Math.max(0, currentX + (newDepth - depth) * INDENT_W);
      const treeContentTop =
        id("tree").getBoundingClientRect().top - paneRect.top;
      let guideTop;
      if (targetParent) {
        const parentEl = paneEl.querySelector(
          `.node-row[data-id="${targetParent}"]`,
        );
        guideTop = parentEl
          ? parentEl.getBoundingClientRect().bottom - paneRect.top
          : treeContentTop;
      } else {
        guideTop = treeContentTop;
      }
      const nodeBottom = nodeRect.bottom - paneRect.top;
      guide.style.left = guideX + "px";
      guide.style.top = guideTop + "px";
      guide.style.height = Math.max(0, nodeBottom - guideTop) + "px";
      guide.style.bottom = "auto";
      guide.style.display = "block";
    } else {
      guide.style.display = "none";
    }

    if (targetParent === undefined) return;

    if (newDepth < depth) {
      const currentParent = findParent(nodeId, graph.nodes);
      if (currentParent) {
        const parentWrap = id("tree").querySelector(
          `.node[data-id="${currentParent}"]`,
        );
        if (parentWrap) parentWrap.classList.add("insert-after");
      } else if (targetParent === "") {
        id("drop-root").classList.add("drag-over");
      }
    } else if (newDepth > depth) {
      if (targetParent) {
        const el = document.querySelector(
          `.node-row[data-id="${targetParent}"]`,
        );
        if (el) el.classList.add("indent-target");
      }
    }
  }

  function onMove(e) {
    if (!dragging) return;
    showDragFeedback(e, calcNewDepth(e.clientX));
  }

  async function onUp(e) {
    dragging = false;
    document.removeEventListener("mousemove", onMove);
    row.removeEventListener("dragstart", preventDragStart);
    id("level-badge").style.display = "none";
    document
      .querySelectorAll(".node-row.indent-target")
      .forEach((el) => el.classList.remove("indent-target"));
    document
      .querySelectorAll(".node.insert-before,.node.insert-after")
      .forEach((el) => {
        el.classList.remove("insert-before", "insert-after");
      });
    id("drop-root").classList.remove("drag-over");
    const g = id("indent-guide");
    if (g) g.style.display = "none";

    const newDepth = calcNewDepth(e.clientX);
    if (newDepth === depth) return;
    const targetParentId = calcDragTarget(nodeId, depth, newDepth);
    if (targetParentId === undefined) return;

    // レベル UP の場合は、新親の子リスト末尾に追加されると視覚位置が大きくズレる。
    // ノードの新しい深さと同じ depth にいる旧祖先 (＝新親の子で、ノードの元の系統)
    // の直後に位置させると「その場でレベルだけ変わった」感が出る。
    let refForOrder = null;
    if (newDepth < depth) {
      const stepsUp = depth - newDepth;
      refForOrder = findParent(nodeId, graph.nodes);
      for (let i = 1; i < stepsUp && refForOrder; i++) {
        refForOrder = findParent(refForOrder, graph.nodes);
      }
    }

    await reparent(nodeId, targetParentId);
    if (refForOrder) await reorderNode(nodeId, refForOrder, "after", true);
  }
}

// インクルード依存グラフは static/addons/c-include/addon.js にある。

// ===== CODE SNAPSHOT =====
// 実装は editor.js の exportSelectionSnapshot() を参照
async function exportNodeSnapshot() {
  const node = selNode ? graph.nodes[selNode] : null;
  if (!node) { st('ノードを選択してください'); return; }

  const m = node.match || {};
  const file = m.file || '';
  const line = m.line || 0;
  if (!file || !line) { st('ファイル情報がありません'); return; }

  st('スナップショット生成中...');

  // 関数本体を取得
  const res = await fetch(`/api/func-body?file=${encodeURIComponent(file)}&line=${line}`).catch(() => null);
  if (!res || !res.ok) { st('コードの取得に失敗しました'); return; }
  const { body, start_line: startLine } = await res.json();
  if (!body) { st('コードの取得に失敗しました'); return; }

  const codeLines = body.split('\n');

  // 行メモを取得（file::line の形式で localStorage に保存されている）
  const allMemos = (() => {
    try { return JSON.parse(localStorage.getItem('grepnavi-line-memos') || '{}'); } catch { return {}; }
  })();
  // この関数の範囲の行メモだけ抽出 { lineNo: memoText }
  const memos = {};
  Object.entries(allMemos).forEach(([k, v]) => {
    const [f, l] = k.split('::');
    if (f === file && v) {
      const ln = parseInt(l);
      if (ln >= startLine && ln < startLine + codeLines.length) {
        memos[ln - startLine] = v; // 0-indexed offset
      }
    }
  });

  // Canvas 描画
  const SCALE    = 2;
  const FONT_SIZE = 13;
  const LINE_H   = 20;
  const PAD_X    = 48; // 行番号幅
  const PAD_Y    = 16;
  const CODE_FONT = `${FONT_SIZE}px Consolas, "Courier New", monospace`;
  const MEMO_FONT = `bold ${FONT_SIZE - 1}px "Segoe UI", sans-serif`;
  const MEMO_BG   = '#fffbe6';
  const MEMO_BORDER = '#f0c040';
  const MEMO_H    = LINE_H + 10; // 吹き出しの高さ
  const MEMO_PAD  = 6;

  // 各行の高さを計算（メモがある行は吹き出し分追加）
  const lineHeights = codeLines.map((_, i) => LINE_H + (memos[i] ? MEMO_H + 4 : 0));
  const totalH = PAD_Y * 2 + lineHeights.reduce((a, b) => a + b, 0);

  // 最長行の幅を計算
  const tmpCanvas = document.createElement('canvas');
  const tmpCtx = tmpCanvas.getContext('2d');
  tmpCtx.font = CODE_FONT;
  const maxLineW = Math.max(...codeLines.map(l => tmpCtx.measureText(l).width));
  const totalW = PAD_X + maxLineW + PAD_Y * 2 + 200; // メモ吹き出し余裕

  const canvas = document.createElement('canvas');
  canvas.width  = totalW * SCALE;
  canvas.height = totalH * SCALE;
  const ctx = canvas.getContext('2d');
  ctx.scale(SCALE, SCALE);

  // 背景
  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, totalW, totalH);

  // シンタックスなしでコード行＋行番号を描画
  let y = PAD_Y;
  codeLines.forEach((codeLine, i) => {
    const absLine = startLine + i;

    // 行番号
    ctx.font = CODE_FONT;
    ctx.fillStyle = '#555';
    ctx.textBaseline = 'top';
    ctx.fillText(String(absLine).padStart(4), 4, y + 3);

    // コード
    ctx.fillStyle = '#d4d4d4';
    ctx.fillText(codeLine, PAD_X, y + 3);

    y += LINE_H;

    // 行メモ（吹き出し）
    if (memos[i]) {
      const memoText = memos[i];
      ctx.font = MEMO_FONT;
      const memoW = ctx.measureText(memoText).width + MEMO_PAD * 2;

      // 吹き出し背景
      const bx = PAD_X + 8;
      const by = y;
      const bw = memoW + 12;
      const bh = MEMO_H;
      const br = 4;

      ctx.fillStyle = MEMO_BG;
      ctx.strokeStyle = MEMO_BORDER;
      ctx.lineWidth = 1.5;
      // 角丸矩形
      ctx.beginPath();
      ctx.moveTo(bx + br, by);
      ctx.lineTo(bx + bw - br, by);
      ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + br);
      ctx.lineTo(bx + bw, by + bh - br);
      ctx.quadraticCurveTo(bx + bw, by + bh, bx + bw - br, by + bh);
      ctx.lineTo(bx + br, by + bh);
      ctx.quadraticCurveTo(bx, by + bh, bx, by + bh - br);
      ctx.lineTo(bx, by + br);
      ctx.quadraticCurveTo(bx, by, bx + br, by);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // メモ印（モノクロ記号。カラー絵文字は他の記号から浮く）とテキスト
      ctx.fillStyle = '#666';
      ctx.font = `${FONT_SIZE - 1}px sans-serif`;
      ctx.fillText('✎', bx + MEMO_PAD - 2, by + (bh - FONT_SIZE) / 2);
      ctx.fillStyle = '#333';
      ctx.font = MEMO_FONT;
      ctx.fillText(memoText, bx + MEMO_PAD + 18, by + (bh - (FONT_SIZE - 1)) / 2);

      y += MEMO_H + 4;
    }
  });

  // ダウンロード
  const label = (node.label || m.text || 'snapshot').replace(/[^\w\-]/g, '_').slice(0, 40);
  const a = document.createElement('a');
  a.download = `${label}.png`;
  a.href = canvas.toDataURL('image/png');
  a.click();
  st('スナップショットを出力しました');
}

if (typeof module !== "undefined")
  module.exports = {
    assignTreeMemos,
    groupLooseMemos,
    computeDepths,
    findParent,
    findGrandparent,
    clientIsDescendant,
    getNodeSiblings,
  };
