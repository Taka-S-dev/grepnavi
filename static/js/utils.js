// ===== CONSTANTS =====
const SPINNER_FRAMES = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
const LIMIT = 1000, BATCH_MS = 80, DRAG_STEP = 30;
const NODE_COLOR_PRESETS = {
  vivid: ['#4a9edd','#3dbfa0','#d4875a','#d4c45a','#b87ac8'],
  muted: ['#5a7a9a','#4a8a72','#8a6040','#7a7040','#7a5a8a'],
  dark:  ['#2a3d52','#243d30','#3d2a1a','#3a3a1a','#2d2038'],
};
const NODE_COLOR_PRESET_ORDER = ['vivid','muted','dark'];
let _nodeColorPreset = localStorage.getItem('grepnavi-node-color-preset') || 'vivid';
let NODE_COLORS = [...NODE_COLOR_PRESETS[_nodeColorPreset]];

function cycleNodeColorPreset() {
  const idx = NODE_COLOR_PRESET_ORDER.indexOf(_nodeColorPreset);
  _nodeColorPreset = NODE_COLOR_PRESET_ORDER[(idx + 1) % NODE_COLOR_PRESET_ORDER.length];
  localStorage.setItem('grepnavi-node-color-preset', _nodeColorPreset);
  NODE_COLORS.splice(0, NODE_COLORS.length, ...NODE_COLOR_PRESETS[_nodeColorPreset]);
}

function nodeColorPresetLabel() {
  return {vivid:'色:鮮', muted:'色:淡', dark:'色:暗'}[_nodeColorPreset] || '色';
}
const KIND_LABEL = {define:'macro', struct:'struct', enum:'enum', union:'union', typedef:'typedef', typedef_close:'typedef', func:'fn', enum_member:'enum', var:'var', member:'member'};
const KIND_COLOR = {define:'#a06000', struct:'#4a5bbf', enum:'#4a5bbf', union:'#4a5bbf', typedef:'#1e7d82', typedef_close:'#1e7d82', func:'#1e6e40', enum_member:'#4a5bbf', var:'#6b5b95', member:'#6b5b95'};
// サーバが新しい kind を返してもバッジが "undefined" にならないためのフォールバック
const kindLabel = k => KIND_LABEL[k] || k;
const kindColor = k => KIND_COLOR[k] || '#555';


// ===== DOM / ESCAPE =====
const id = s => document.getElementById(s);
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const trunc = (s,n) => s&&s.length>n ? s.slice(0,n)+'…' : s||'';

// ===== TEXT =====
function wrapText(text, maxChars, maxLines = 3) {
  return wrapTextNL(text.replace(/\n/g, ' '), maxChars, maxLines);
}

function wrapTextNL(text, maxChars, maxLines = 6) {
  const lines = [];
  for(const para of text.split('\n')) {
    if(lines.length >= maxLines) break;
    if(!para.trim()) { lines.push(''); continue; }
    const words = para.split(/\s+/);
    let cur = '';
    for(const w of words) {
      if(lines.length >= maxLines) break;
      const next = cur ? cur + ' ' + w : w;
      if(next.length > maxChars) {
        if(cur) lines.push(cur);
        cur = w.slice(0, maxChars);
      } else {
        cur = next;
      }
    }
    if(cur && lines.length < maxLines) lines.push(cur);
  }
  return lines.length ? lines : [text.slice(0, maxChars)];
}

function shortPath(p) {
  if(!p) return '';
  const parts = p.replace(/\\/g,'/').split('/');
  if(parts.length <= 4) return parts.join('/');
  return '\u2026/' + parts.slice(-3).join('/');
}

function labelFrom(m) {
  if(!m) return '';
  return shortPath(m.file||'') + (m.line?':'+m.line:'');
}

// ===== 別ルートの検出 =====
// グラフは root を切り替えても残るので、linux の調査に openssl のノードが
// 混ざることがある。複数プロジェクトを見比べる使い方は塞がないが、
// どちらのツリーのものかは常に分かるようにする。
//
// 現在の root の外なら「そのファイルがどのツリーに属するか」を表す短い名前を返す。
// root 配下なら空文字。
function foreignRootName(file, root) {
  if(!file || !root) return '';
  const norm = p => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const f = norm(file), r = norm(root);
  if((f + '/').toLowerCase().startsWith((r + '/').toLowerCase())) return '';

  // root と共通する部分の次のセグメントが、そのファイル側のツリー名。
  //   root = .../work/C/linux, file = .../work/C/openssl-1.1.1q/ssl/x.c → openssl-1.1.1q
  const fp = f.split('/'), rp = r.split('/');
  let i = 0;
  while(i < fp.length && i < rp.length && fp[i].toLowerCase() === rp[i].toLowerCase()) i++;
  // 共通部分が無い（別ドライブ等）ならファイル側の先頭を出す
  return fp[i] || fp[0] || '';
}

// ===== ツリーの帯 (同じディレクトリの塊) =====
// 木を俯瞰したときに「どこで別のモジュールへ渡ったか」が見えるように、
// 同じディレクトリのノードを同じ色の面で包む。単位はディレクトリで、
// ファイルではない。ファイル単位だと帯が細切れになって俯瞰にならない。
//
// nodeDir: 帯の鍵。root 配下なら root からの相対ディレクトリ ("" は root 直下)。
// root 外なら foreignRootName を頭に付けて、別ツリーの同名ディレクトリと混ざらないようにする。
function nodeDir(file, root) {
  if(!file) return '';
  const norm = p => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const f = norm(file);
  const dir = f.slice(0, f.lastIndexOf('/') + 1).replace(/\/$/, '');
  if(root) {
    const r = norm(root);
    if((dir + '/').toLowerCase().startsWith((r + '/').toLowerCase())) return dir.slice(r.length + 1);
    const foreign = foreignRootName(file, root);
    if(foreign) {
      const i = dir.toLowerCase().indexOf(foreign.toLowerCase());
      return i >= 0 ? dir.slice(i) : dir;
    }
  }
  return dir;
}

// bandLabel: 帯の先頭に一度だけ書く名前。親の帯の中なら共通の接頭辞を落として差分だけ出す。
//   親 "drivers/net/ethernet/intel"、子 "drivers/net/ethernet/intel/e1000e" → "e1000e/"
// 深いツリーで毎回フルパスが出ると、名前が邪魔になって面が見えなくなる。
function bandLabel(dir, parentDir) {
  if(dir === '' ) return './';
  if(parentDir !== undefined && parentDir !== '' && (dir + '/').startsWith(parentDir + '/')) {
    return dir.slice(parentDir.length + 1) + '/';
  }
  return dir + '/';
}

// adjacentDistinctBands は並んだディレクトリに色番号を割り当てる。基本は bandOf(dir)
// （ツリーと同じ色）だが、色は count 色の使い回しなので、別のディレクトリが同じ色に
// なることがある。隣り合う別ディレクトリが同じ色だと境目が見えないので、そのときだけ
// 次の色へずらす。同じディレクトリが続く間は同じ色のまま。
function adjacentDistinctBands(dirs, bandOf, count) {
  const out = [];
  let prevDir, prevBand = -1;
  for(const dir of dirs) {
    let b;
    if(out.length && dir === prevDir) {
      b = prevBand;
    } else {
      b = bandOf(dir);
      if(b === prevBand) b = (b + 1) % count;
    }
    out.push(b);
    prevDir = dir;
    prevBand = b;
  }
  return out;
}

// splitNodeLabel: 「関数名 — 説明」の形のラベルを名前と説明に分ける。
// 名前だけ太くして、目が止まる場所を作るため。区切りが無ければ全体を名前として扱う。
function splitNodeLabel(label) {
  const s = label || '';
  const m = /^(.*?\S)\s*(?:[—–]|[:：]\s|：|\s-\s|→|➜)\s*(\S.*)$/.exec(s);
  if(!m) return { head: s, rest: '' };
  return { head: m[1], rest: m[2] };
}

// previewLines は吹き出しに出す行を整える。タブは幅 4 に開き、極端に長い行は切る。
// focusIndent は、ノードの行の前後 focusCtx 行に共通する字下げの幅。深いブロックの
// 中のノードは左半分が空白になるので、呼び出し側がこの幅だけ横スクロールして
// 開く。字下げそのものは落とさない: スクロールして外側の行を見たときに、
// ブロックの入れ子が実物と違って見えてしまう。
function previewLines(lines, maxLen, focusCtx) {
  const rows = lines.map(l => {
    let t = (l.text || '').replace(/\t/g, '    ').replace(/\s+$/, '');
    if (maxLen && t.length > maxLen) t = t.slice(0, maxLen - 1) + '…';
    return { line: l.line, text: t, isMatch: !!l.is_match };
  });
  const at = rows.findIndex(r => r.isMatch);
  const near = at < 0 ? rows : rows.slice(Math.max(0, at - focusCtx), at + focusCtx + 1);
  const indents = near.filter(r => r.text).map(r => r.text.match(/^ */)[0].length);
  return { rows, focusIndent: indents.length ? Math.min(...indents) : 0 };
}

// startsInsideBlockComment は、切り出した行の並びがブロックコメントの途中から
// 始まっているかを返す。開く /* より先に閉じる */ が現れたら途中から。
// 途中から始まる断片をそのまま色付けすると、コメントの地の文がコードとして塗られる。
function startsInsideBlockComment(texts) {
  for (const t of texts) {
    const close = t.indexOf('*/'), open = t.indexOf('/*');
    if (close >= 0 && (open < 0 || close < open)) return true;
    if (open >= 0) return false;
  }
  return false;
}

// 関数呼び出しの形をしていても名前ではない語（エディタの色付けと同じ一覧）
const C_CALL_SKIP = new Set([
  'if', 'else', 'while', 'for', 'switch', 'return', 'sizeof', 'typeof', 'do',
  'case', 'break', 'continue', 'goto', 'default', 'defined', 'offsetof',
]);

// cIdentRanges は C の 1 行から、エディタが字句の色に重ねているのと同じ色を付ける
// 範囲を返す: 索引にあるマクロ・enum メンバと、関数呼び出しの名前。excluded は
// コメント・文字列・数値の範囲 ([開始, 終了) の組) で、そこに掛かる語は塗らない。
// マクロは関数呼び出しの形でもマクロの色にする（エディタと同じ優先順）。
function cIdentRanges(text, excluded, macros) {
  const out = [];
  const re = /[A-Za-z_]\w*/g;
  let m;
  while ((m = re.exec(text))) {
    const start = m.index, end = start + m[0].length;
    if (start > 0 && /\w/.test(text[start - 1])) continue;
    if (excluded.some(([a, b]) => start < b && end > a)) continue;
    if (macros && macros.has(m[0])) {
      out.push({ start, end, cls: 'monaco-define-macro' });
    } else if (!C_CALL_SKIP.has(m[0]) && /^\s*\(/.test(text.slice(end))) {
      out.push({ start, end, cls: 'monaco-local-func' });
    }
  }
  return out;
}

// previewSide は、コードの吹き出しを目印 (rc) のどちら側に出すかと、その幅・左端を決める。
// 右に入れば右。入らなければ左。右端のパネルの中から出すときは panelLeft（パネルの
// 左端）を渡すと、パネルを覆わないようにその左へ出す。どちらも狭ければ 'below'。
// 下に出すのは最後の手段: 下の行を覆って、クリックできなくする。
function previewSide(rc, winW, panelLeft) {
  const GAP = 36, MIN = 420, MAX = 920;
  const roomRight = winW - 8 - (rc.right + GAP);
  if(panelLeft == null && roomRight >= MIN) {
    return { side: 'right', width: Math.min(MAX, roomRight), left: rc.right + GAP };
  }
  const edge = panelLeft != null ? panelLeft - 8 : rc.left - GAP;
  const roomLeft = edge - 8;
  if(roomLeft >= MIN) {
    const width = Math.min(MAX, roomLeft);
    return { side: 'left', width, left: edge - width };
  }
  return { side: 'below', width: 0, left: 0 };
}

// tileRects は n 枚の窓を area ({left, top, width, height}) の中へ横一列に、重ならない
// ように並べる矩形を返す。1 枚が minW を割るほど多いときは入る枚数だけにして、
// 返す skipped に「先頭から何枚を省いたか」を入れる（省くのは先頭側。呼び出し側は
// 見たい側を後ろに並べる）。
function tileRects(n, area, gap, minW) {
  const fit = Math.max(1, Math.floor((area.width + gap) / (minW + gap)));
  const count = Math.min(n, fit);
  const w = Math.floor((area.width - gap * (count - 1)) / count);
  const rects = [];
  for(let i = 0; i < count; i++) {
    rects.push({ left: area.left + i * (w + gap), top: area.top, width: w, height: area.height });
  }
  return { rects, skipped: n - count };
}

// locationText は、選んだ行のパスと行の範囲を 1 行の文字列にする
// （`C:/work/openssl/ssl/ssl_lib.c:1026-1030`）。AI への質問に貼るためのもので、
// パスは絶対パスのまま: 相手がルートを知らなくても通じ、絶対パスを前提にした MCP のツールにも
// そのまま渡せる。区切りは / に揃える（\ は貼った先で打ち消し文字と読まれることがある）。
function locationText(file, startLine, endLine) {
  const p = (file || '').replace(/\\/g, '/');
  return endLine > startLine ? `${p}:${startLine}-${endLine}` : `${p}:${startLine}`;
}

// parseLocation は貼り付けた「場所」の文字列をパスと行に分ける。AI の回答や
// ツールの出力に出る形をそのまま Ctrl+P に貼れるようにするためで、行の書き方は
// 揃っていない: `a/b.c:76`、`a/b.c:76:3`、`a/b.c:76-80`、`a/b.c l76`、`a/b.c(76)`、
// `a/b.c#L76`、`a/b.c 76行`、`a/b.c の 76 行目`。囲んでいる引用符・バッククォート・
// 括弧は落とす。行が無ければ line は 0
function parseLocation(text) {
  let s = (text || '').trim().replace(/^[`'"<(\[]+|[`'"'>)\],.;]+$/g, '');
  let line = 0;
  const m = s.match(/(?:\s*(?::|#L|#|\(|\s+l|\s+line\s*|\s*の\s*|\s+(?=\d+\s*行))\s*(\d+)(?:\s*(?:行目?|\)|[:\-–]\d+)*)\s*)$/i);
  if (m && m.index > 0) {
    line = parseInt(m[1], 10);
    s = s.slice(0, m.index);
  }
  return { path: s.trim().replace(/[`'"]+$/, ''), line };
}

// ===== 待っている間の表示 =====
// setBusy は el の中身を「回る印 + text」にする。
function setBusy(el, text) {
  el.textContent = '';
  const s = document.createElement('span');
  s.className = 'gn-spinner';
  el.appendChild(s);
  el.appendChild(document.createTextNode(text));
}

// stBusy は状態欄に回る印付きで text を出し、止める関数を返す。
// 結果の文言を出す前に必ず止めること（止めないと次のコマで上書きされる）。
function stBusy(text) {
  let i = 0;
  st(SPINNER_FRAMES[0] + ' ' + text);
  const t = setInterval(() => {
    i = (i + 1) % SPINNER_FRAMES.length;
    st(SPINNER_FRAMES[i] + ' ' + text);
  }, 80);
  return () => clearInterval(t);
}

// ===== コードのプレビュー =====
// ノードのホバーとピッカーの両方が、ファイルの一部をエディタと同じ色で出す。

// プレビュー用のマクロ名。エディタと同じ索引 (/api/ctags/macros) から取る。
// 索引の作り直しを追いかける仕組みは持たず、短い時間だけ覚える。
const _previewMacros = new Map(); // file → { at, set }
async function previewMacroNames(file) {
  const hit = _previewMacros.get(file);
  if (hit && Date.now() - hit.at < 60000) return hit.set;
  if (!window._ctagsIndexed || !window._ctagsIndexed()) return null;
  try {
    const r = await fetch('/api/ctags/macros?file=' + encodeURIComponent(file));
    if (!r.ok) return null;
    const d = await r.json();
    if (!d.ready) return null;
    const set = new Set(d.macros || []);
    _previewMacros.set(file, { at: Date.now(), set });
    return set;
  } catch (_) {
    return null;
  }
}

// wrapTextRanges は el の文字位置 ranges ([{start,end,cls}] 昇順) を span で包む。
// 色付け済みの HTML は字句ごとの span に分かれているので、文字列ではなく
// テキストノードを辿って位置を合わせる。
function wrapTextRanges(el, ranges) {
  if (!ranges.length) return;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  let pos = 0, ri = 0;
  for (const node of nodes) {
    const v = node.nodeValue;
    const start = pos, end = pos + v.length;
    pos = end;
    const inside = [];
    while (ri < ranges.length && ranges[ri].start < end) {
      if (ranges[ri].start >= start && ranges[ri].end <= end) inside.push(ranges[ri]);
      ri++;
    }
    if (!inside.length) continue;
    const frag = document.createDocumentFragment();
    let at = start;
    for (const r of inside) {
      if (r.start > at) frag.appendChild(document.createTextNode(v.slice(at - start, r.start - start)));
      const sp = document.createElement('span');
      sp.className = r.cls;
      sp.textContent = v.slice(r.start - start, r.end - start);
      frag.appendChild(sp);
      at = r.end;
    }
    if (at < end) frag.appendChild(document.createTextNode(v.slice(at - start)));
    node.parentNode.replaceChild(frag, node);
  }
}

// loadCodePreview は file の line の前後 ctx 行を取り、行の並びの HTML を作る。
// 返すのは { html, apply }。html を `.np-code > .np-lines` の中に入れて画面に出して
// から apply(.np-code の要素) を呼ぶと、C の重ね色を付け、line を縦の中央に、
// その前後の字下げを左端に寄せる（寸法を測るので、表示した後でないと効かない）。
// opts.noMatch: line を強調も中央寄せもしない（ファイルの先頭を見せるとき）。
async function loadCodePreview(file, line, ctx, opts) {
  opts = opts || {};
  let lines;
  try {
    const r = await fetch('/api/snippet?' + new URLSearchParams({ file, line, ctx }));
    if (!r.ok) return null;
    lines = await r.json();
  } catch (_) {
    return null;
  }
  if (!Array.isArray(lines) || !lines.length) return null;
  if (opts.noMatch) lines.forEach(l => { l.is_match = false; });
  const { rows, focusIndent } = previewLines(lines, 400, opts.focusCtx == null ? 4 : opts.focusCtx);
  let html = rows.map(r => esc(r.text));
  const lang = detectLang(file);
  const isC = lang === 'c' || lang === 'cpp';
  let tokens = null, macros = null;
  if (lang && typeof loadMonaco === 'function') {
    try {
      await loadMonaco();
      // エディタをまだ開いていないとテーマは既定の明るいもので、暗い背景では
      // 読めない濃い青が付く。エディタのテーマは vs-dark を継いで字句の色を
      // 変えていないので、ここで vs-dark にしておけば同じ色になる。
      if (!monacoEditor) monaco.editor.setTheme('vs-dark');
      // 断片がブロックコメントの途中から始まるときは、開く記号を 1 行足して
      // 字句解析にコメントだと分からせ、その 1 行は結果から捨てる
      const texts = rows.map(r => r.text);
      const lead = isC && startsInsideBlockComment(texts) ? 1 : 0;
      const src = (lead ? '/*\n' : '') + texts.join('\n');
      const colored = (await monaco.editor.colorize(src, lang, {})).split('<br/>').slice(lead);
      if (colored.length >= rows.length) html = colored;
      if (isC) {
        tokens = monaco.editor.tokenize(src, lang).slice(lead);
        macros = await previewMacroNames(file);
      }
    } catch (_) {}
  }
  const out = rows
    .map((r, i) =>
      `<div class="np-line${r.isMatch ? ' np-match' : ''}" data-line="${r.line}"><span class="np-no">${r.line}</span><span class="np-text">${html[i] || ''}</span></div>`)
    .join('');
  return {
    html: out,
    apply(box) {
      // C はエディタと同じく、字句の色の上にマクロと関数呼び出しの色を重ねる
      if (tokens) {
        box.querySelectorAll('.np-text').forEach((el, i) => {
          const toks = tokens[i] || [];
          const text = rows[i].text;
          const excluded = [];
          toks.forEach((t, k) => {
            if (/comment|string|number/.test(t.type)) excluded.push([t.offset, k + 1 < toks.length ? toks[k + 1].offset : text.length]);
          });
          wrapTextRanges(el, cIdentRanges(text, excluded, macros));
        });
      }
      const hit = box.querySelector('.np-match');
      if (!hit) return;
      box.scrollTop = hit.offsetTop - (box.clientHeight - hit.offsetHeight) / 2;
      const probe = hit.querySelector('.np-text');
      if (probe && focusIndent > 0) {
        const text = rows.find(r => r.isMatch).text;
        const chW = text.length ? probe.getBoundingClientRect().width / text.length : 0;
        box.scrollLeft = Math.max(0, (focusIndent - 1) * chW);
      }
    },
  };
}

// layerGraph は「使う側 → 使われる側」の辺の集合を、左から右へ流れる層に並べる。
// 誰にも使われないノードが列 0、使う側の最大列 + 1 がそのノードの列。参照が
// 一方向なら全部左→右に流れ、構造が層になっているかが形で読める。
// 循環（相互参照）は戻り辺として外し、back に返す。描く側はそれを右→左の
// 赤い矢印にして「絡まり」だけを目立たせる。
// 戻り辺は少ないほど図が読めるので、選び方は「使う側を前、使われる側を後ろ」に
// 並べる貪欲法（Eades–Lin–Smyth）: 使われるだけのノードを後ろへ、使うだけの
// ノードを前へ送り、残りは (使う − 使われる) が最大のものを前に出す。並びに
// 逆らう辺が戻り辺。深さ優先の訪問順で決めると、全員が相互参照している
// モジュールで意味のない 1 本の鎖ができ、残りが全部赤になる。
// 返り値: { cols: [[name, ...], ...], col: Map(name → 列), back: [[from, to], ...] }
function layerGraph(edges, opts) {
  const nodes = new Set();
  for (const e of edges) { nodes.add(e.from); nodes.add(e.to); }
  const names = [...nodes].sort();
  const simple = edges.filter(e => e.from !== e.to);
  const alive = new Set(names);
  const outDeg = n => simple.filter(e => e.from === n && alive.has(e.to)).length;
  const inDeg = n => simple.filter(e => e.to === n && alive.has(e.from)).length;
  const front = [], tail = [];
  while (alive.size) {
    let moved = true;
    while (moved) {
      moved = false;
      for (const n of [...alive]) {
        if (outDeg(n) === 0) { tail.unshift(n); alive.delete(n); moved = true; }
      }
      for (const n of [...alive]) {
        if (alive.has(n) && inDeg(n) === 0) { front.push(n); alive.delete(n); moved = true; }
      }
    }
    if (!alive.size) break;
    let best = null, bestD = -Infinity;
    for (const n of alive) {
      const d = outDeg(n) - inDeg(n);
      if (d > bestD) { best = n; bestD = d; }
    }
    front.push(best); alive.delete(best);
  }
  const rank = new Map([...front, ...tail].map((n, i) => [n, i]));
  const back = new Set();
  for (const e of simple) if (rank.get(e.from) > rank.get(e.to)) back.add(e.from + '\u0000' + e.to);
  const isBack = (a, b) => back.has(a + '\u0000' + b);
  // 戻り辺を除いた向きで、使う側の最大列 + 1
  const users = new Map(names.map(n => [n, []]));
  for (const e of edges) if (!isBack(e.from, e.to) && e.from !== e.to) users.get(e.to).push(e.from);
  const col = new Map();
  const colOf = n => {
    if (col.has(n)) return col.get(n);
    col.set(n, 0); // 循環は戻り辺で切ってあるので再入しないが、念のための番人
    let c = 0;
    for (const u of users.get(n)) c = Math.max(c, colOf(u) + 1);
    col.set(n, c);
    return c;
  };
  for (const n of names) colOf(n);
  // sinksLast: 使われるだけのノード（土台）を最後の列に揃える。深さだけで列を決めると、
  // 浅い所からしか使われない土台が途中の列に置かれ、「最後の列 = 土台」と読めない
  if (opts && opts.sinksLast) {
    const hasOut = new Set();
    for (const e of edges) if (!isBack(e.from, e.to) && e.from !== e.to) hasOut.add(e.from);
    let last = 0;
    for (const c of col.values()) last = Math.max(last, c);
    for (const n of names) if (!hasOut.has(n) && users.get(n).length) col.set(n, last);
  }
  const cols = [];
  for (const n of names) {
    const c = col.get(n);
    (cols[c] || (cols[c] = [])).push(n);
  }
  // 途中の列が空になることがある（土台だけだった列）。詰める
  const packed = cols.filter(c => c && c.length);
  packed.forEach((c, i) => c.forEach(n => col.set(n, i)));
  return { cols: packed, col, back: [...back].map(k => k.split('\u0000')) };
}

// treeTabBadges は、見ていないタブに増えたノードの数を出す。seen はタブごとの
// 「最後に見たときの件数」で、見ているタブは毎回更新し、他のタブは開くまで据え置く。
// seen が null（初回）は印を出さず、いまの件数を覚えるだけ。初回以降に現れた
// タブは 0 件から数える（MCP が新しく作ったタブの中身がそのまま印になる）。
function treeTabBadges(seen, trees, activeId) {
  const next = {};
  const badges = {};
  (trees || []).forEach((t) => {
    const n = t.node_count || 0;
    if (!seen || t.id === activeId) {
      next[t.id] = n;
      return;
    }
    const base = Object.prototype.hasOwnProperty.call(seen, t.id) ? seen[t.id] : 0;
    next[t.id] = base;
    if (n > base) badges[t.id] = n - base;
  });
  return { badges, seen: next };
}

// funcMarks は木の行（表示順）ごとに、どの関数の中かを書くかを決める。
// rows は [{ depth, fn }]（fn は関数名、関数の外なら空）。戻り値は行ごとに
// "enter"（新しく入った関数）/ "return"（同じ段で前に通った関数へ戻った）/ ""。
//
// 判定を兄弟の中ではなく表示順でするのは、迷うのが「深く潜った子孫を読んだ後、
// 次の行がどの関数に戻ったのか」だから。同じ関数の兄弟は兄弟どうしでは
// 変わらないので、兄弟だけを見ていると肝心の戻り先に何も出ない。
// 戻り先を "enter" と同じ書き方にしないのは、2 回目の呼び出しに見えるため。
function funcMarks(rows) {
  const seen = []; // seen[d] = 段 d でいまの並びの中で通った関数
  let prev = null;
  return rows.map((r) => {
    const d = r.depth || 0;
    if (!prev || d > prev.depth || !seen[d]) seen[d] = new Set();
    seen.length = d + 1;
    const fn = r.fn || "";
    let kind = "";
    if (fn && (!prev || fn !== prev.fn)) kind = seen[d].has(fn) ? "return" : "enter";
    if (fn) seen[d].add(fn);
    prev = { depth: d, fn };
    return kind;
  });
}

// ルート選択の「PC」の段（ドライブ一覧）を表す。実在のパスとは重ならない名前にしてある
const FB_DRIVES = ":drives";

// fbParentPath はルート選択で ↑ を押したときの行き先。Windows のドライブのルートからは
// 「PC」の段へ上がる。"/" と「PC」の段からは上がれないので "" を返す。
function fbParentPath(path) {
  if (path === FB_DRIVES) return "";
  const parts = (path || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return "";
  if (parts.length === 1 && /^[A-Za-z]:$/.test(parts[0])) return FB_DRIVES;
  const up = parts.slice(0, -1).reduce((acc, p, i) => {
    if (i === 0) return p.endsWith(":") ? p + "/" : "/" + p;
    return acc.replace(/\/$/, "") + "/" + p;
  }, "");
  return up || "/";
}

if (typeof module !== "undefined") module.exports = { shortPath, labelFrom, foreignRootName, nodeDir, bandLabel, splitNodeLabel, previewLines, startsInsideBlockComment, cIdentRanges, adjacentDistinctBands, previewSide, tileRects, locationText, layerGraph, parseLocation, treeTabBadges, funcMarks, FB_DRIVES, fbParentPath };

function extractSym(text) {
  const m = text.match(/\b([a-zA-Z_][a-zA-Z0-9_]{2,})\b/);
  return m ? m[1] + '(' : '';
}

// ===== CSS 変数経由のアニメ時間取得 =====
// CSS animation の duration と JS の cleanup setTimeout を同じ値で動かすためのヘルパ。
// "700ms" / "0.7s" どちらの単位でも ms に正規化。
function cssDurationMs(varName) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  if (v.endsWith('ms')) return parseFloat(v);
  if (v.endsWith('s'))  return parseFloat(v) * 1000;
  return parseFloat(v) || 0;
}

// ===== STATUS =====
function st(msg){ id('st').textContent=msg; }
function stGraph(){
  const nc=Object.keys(graph.nodes).length, ec=(graph.edges||[]).length;
  st(`${nc}ノード / ${ec}エッジ`);
}

// ===== FILE ICONS =====
const MIT_ICON_BASE = '/js/vendor/icons/';
const EXT_TO_ICON = {
  c:'c',h:'h',cpp:'cpp',cc:'cpp',cxx:'cpp',hpp:'hpp',
  go:'go',rs:'rust',py:'python',rb:'ruby',
  js:'javascript',mjs:'javascript',cjs:'javascript',
  ts:'typescript',tsx:'react_ts',jsx:'react',
  html:'html',htm:'html',
  css:'css',scss:'scss',sass:'sass',less:'less',
  json:'json',jsonc:'json',
  yaml:'yaml',yml:'yaml',
  xml:'xml',toml:'toml',ini:'tune',cfg:'tune',conf:'tune',
  env:'tune',lock:'lock',
  sql:'database',
  java:'java',kt:'kotlin',kts:'kotlin',gradle:'gradle',scala:'scala',
  cs:'csharp',
  sh:'shell',bash:'shell',zsh:'shell',fish:'shell',
  bat:'windows_cmd',cmd:'windows_cmd',ps1:'powershell',
  php:'php',lua:'lua',r:'r',dart:'dart',swift:'swift',
  ex:'elixir',exs:'elixir',
  tf:'terraform',tfvars:'terraform',
  vue:'vue',svelte:'svelte',
  md:'markdown',rst:'readme',
  cmake:'cmake',makefile:'makefile',mk:'makefile',
  gitignore:'git',gitattributes:'git',gitmodules:'git',
  editorconfig:'editorconfig',
  npmignore:'npm',dockerignore:'docker',
  eslintignore:'eslint',eslintrc:'eslint',
  prettierrc:'prettier',prettierignore:'prettier',
  babelrc:'babel',
  readme:'readme',license:'license',copying:'license',
  changelog:'changelog',contributing:'contributing',
  authors:'authors',dockerfile:'docker',
};
const _iconCache = {};

function fileIcon(filename) {
  const base = filename.split(/[\\/]/).pop() || filename;
  const ext = (base.split('.').pop() || '').toLowerCase();
  const name = EXT_TO_ICON[ext] || EXT_TO_ICON[base.toLowerCase()];
  if (!name) return `<i class="codicon codicon-file" style="flex-shrink:0;vertical-align:middle;font-size:16px;color:#888;margin-right:3px;width:16px;text-align:center;display:inline-block"></i>`;
  if (_iconCache[name]) return _iconCache[name];
  const html = `<img src="${MIT_ICON_BASE}${name}.svg" width="16" height="16" style="flex-shrink:0;vertical-align:middle;margin-right:3px" onerror="this.replaceWith(fileIconFallback())">`;
  _iconCache[name] = html;
  return html;
}

function fileIconFallback() {
  const el = document.createElement('i');
  el.className = 'codicon codicon-file';
  el.style.cssText = 'flex-shrink:0;vertical-align:middle;font-size:16px;color:#888;margin-right:3px;width:16px;text-align:center;display:inline-block';
  return el;
}

// ===== LANGUAGE DETECTION =====
function detectLang(file) {
  const ext = (file||'').split('.').pop().toLowerCase();
  const map = {
    c:'c', h:'c', cpp:'cpp', cc:'cpp', cxx:'cpp', hpp:'cpp',
    go:'go', py:'python',
    js:'javascript', mjs:'javascript', cjs:'javascript',
    ts:'typescript', tsx:'typescript', jsx:'javascript',
    rs:'rust', java:'java',
    sh:'shell', bash:'shell', zsh:'shell',
    rb:'ruby', cs:'csharp', php:'php',
    kt:'kotlin', kts:'kotlin', swift:'swift', lua:'lua',
    sql:'sql', html:'html', htm:'html',
    css:'css', scss:'scss', sass:'scss', less:'less',
    json:'json', yaml:'yaml', yml:'yaml', xml:'xml',
    md:'markdown',
  };
  return map[ext] || null;
}

// ===== MEMO TOOLTIP =====
function showMemoTip(e, node) {
  if(!node.memo) return;
  const tt = id('memo-tooltip');
  tt.innerHTML = `<span class="mt-label"><i class="codicon codicon-comment"></i> ${esc(node.label || shortPath(node.match?.file||'')+(node.match?.line?':'+node.match.line:''))}</span>${esc(node.memo)}`;
  tt.style.display = 'block';
  moveMemoTip(e);
}

function moveMemoTip(e) {
  const tt = id('memo-tooltip');
  if(tt.style.display === 'none') return;
  const x = e.clientX + 18, y = e.clientY - 10;
  tt.style.left = Math.min(x, window.innerWidth  - tt.offsetWidth  - 8) + 'px';
  tt.style.top  = Math.max(4, Math.min(y, window.innerHeight - tt.offsetHeight - 8)) + 'px';
}

function hideMemoTip() { id('memo-tooltip').style.display = 'none'; }

// ===== ENCODING BUTTON =====
const ENC_LABELS = { '': 'UTF-8', 'sjis': 'SJIS', 'euc-jp': 'EUC-JP', 'utf-16le': 'UTF-16' };
const ENC_CYCLE  = ['', 'sjis', 'euc-jp', 'utf-16le'];
function updateEncBtn(enc) {
  const btn = id('enc-btn');
  if(!btn) return;
  btn.dataset.enc = enc || '';
  btn.textContent = ENC_LABELS[enc] || 'UTF-8';
  btn.classList.toggle('active', !!enc);
}
function getSearchEnc() {
  return id('enc-btn')?.dataset.enc || '';
}
// setSearchEnc は検索エンコーディングを変更して保存し、クエリがあれば再検索する。
function setSearchEnc(enc) {
  updateEncBtn(enc);
  const saved = JSON.parse(localStorage.getItem('grepnavi-settings') || '{}');
  saved.enc = enc;
  localStorage.setItem('grepnavi-settings', JSON.stringify(saved));
  if(id('q')?.value.trim() && typeof doSearch === 'function') doSearch();
}
// cycleSearchEncFromBadge は SJIS バッジ等から呼ばれ、非 UTF-8 系のみを循環する。
// 最初の遷移は SJIS（日本語コードベースで最も多い）にジャンプする。
function cycleSearchEncFromBadge() {
  const cur = getSearchEnc();
  const nonUtf8 = ['sjis', 'euc-jp', 'utf-16le'];
  const idx = nonUtf8.indexOf(cur);
  const next = idx < 0 ? 'sjis' : nonUtf8[(idx + 1) % nonUtf8.length];
  setSearchEnc(next);
}

// ===== ダイアログをパネルとして扱う (移動・リサイズ・位置の記憶) =====
//
// コードを書くダイアログは中央固定だと使えない。構造体のメンバー名を調べてから
// printf に書く、といった作業で背面のエディタやピークと場所を取り合うため。
// 位置を覚えるのは、毎回中央に戻ると位置取りをやり直すことになるから。

const _panelKey = (key) => 'grepnavi-panel-' + key;

function _panelGeom(box) {
  const r = box.getBoundingClientRect();
  return { x: Math.round(r.left), y: Math.round(r.top), w: box.offsetWidth, h: box.offsetHeight };
}

// インラインで付けた位置・大きさを外し、CSS 既定の中央配置へ戻す。
function _resetPanelStyles(box) {
  for (const p of ['position', 'margin', 'left', 'top', 'width', 'height']) box.style[p] = '';
}

// パネル扱いを解除する。1つの箱を使い回している汎用モーダルが、次の用途で
// 動かせたり位置を覚えたりしないようにする。
// 重なり順はここでは戻さない — 直前に前へ出したモーダル自身を引きずり下ろす。
// 戻すのは閉じるときの _lowerModal。
function clearPanelGeom(box) {
  if (!box) return;
  box._panelKey = null;
  _resetPanelStyles(box);
  const handle = box.querySelector('.node-modal-title, #input-modal-title');
  if (handle) { handle.style.cursor = ''; handle.removeAttribute('title'); }
}

// 覚えた位置・大きさを戻す。ダイアログを開いた直後に呼ぶ
// (display:none のままでは寸法が測れないため)。
function restorePanel(box, key) {
  if (!box) return;
  // 先に必ず素へ戻す。同じ箱を用途ごとに使い回しているので、記憶が無い用途を
  // 開いたときに前の用途の位置・大きさが残っていると、そこに居座ってしまう。
  _resetPanelStyles(box);
  let g = null;
  try { g = JSON.parse(localStorage.getItem(_panelKey(key)) || 'null'); } catch { /* ignore */ }
  if (!g) return;
  // flex による中央寄せから絶対座標へ切り替える (left/top を効かせるため)。
  box.style.position = 'fixed';
  box.style.margin = '0';
  if (g.w) box.style.width = g.w + 'px';
  if (g.h) box.style.height = g.h + 'px';
  // 画面の解像度が変わっていても、全体が画面内に収まるようにする。
  // 下端をはみ出させると OK/キャンセルの行が画面外に出て押せなくなる。
  const w = box.offsetWidth || 420, h = box.offsetHeight || 260;
  box.style.left = Math.max(4, Math.min(g.x, window.innerWidth - Math.min(w, window.innerWidth - 8))) + 'px';
  box.style.top = Math.max(4, Math.min(g.y, Math.max(4, window.innerHeight - h - 4))) + 'px';
}

// handle を掴んで box を動かせるようにする。CSS の resize による大きさ変更も
// 一緒に記憶する。handle のダブルクリックで既定の位置・大きさへ戻す。
//
// 汎用入力モーダルは1つの箱を使い回すので、パネルとして振る舞ってよいのは
// コード編集のときだけ。リスナは一度しか張らない代わりに、box._panelKey が
// 入っている間だけ動く（外れている間は素の中央モーダルのまま）。
function makePanelDraggable(box, handle, key) {
  if (!box || !handle) return;
  box._panelKey = key;
  handle.style.cursor = 'move';
  handle.title = 'ドラッグで移動 / ダブルクリックで元の位置へ';
  if (box._panelBound) return;
  box._panelBound = true;

  const save = () => {
    if (!box._panelKey) return;
    try { localStorage.setItem(_panelKey(box._panelKey), JSON.stringify(_panelGeom(box))); } catch { /* ignore */ }
  };

  handle.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !box._panelKey) return;
    e.preventDefault(); // ヘッダ文字列の選択を始めない
    const r = box.getBoundingClientRect();
    box.style.position = 'fixed';
    box.style.margin = '0';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    let moved = false;
    const onMove = (mv) => {
      moved = true;
      // 端まで持って行っても掴み直せるよう、ヘッダが画面内に残る範囲で止める。
      box.style.left = Math.max(60 - box.offsetWidth, Math.min(mv.clientX - dx, window.innerWidth - 60)) + 'px';
      box.style.top = Math.max(0, Math.min(mv.clientY - dy, window.innerHeight - 30)) + 'px';
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      // 動かしていないなら覚えない (タイトルを一度クリックしただけで位置が
      // 固定されないように)。ここで位置を素へ戻してはいけない —— 復元した
      // 位置ごと消えてしまう。記憶しなければ次に開いたときは既定へ戻る。
      if (moved) save();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });

  // リサイズハンドルは CSS 側 (resize:both) なので、終わりを mouseup で拾う。
  // ResizeObserver だと開いた瞬間の 0→既定サイズでも発火し、触っていない
  // 大きさを覚えてしまう。
  let lastW = 0, lastH = 0;
  box.addEventListener('mousedown', () => {
    lastW = box.offsetWidth; lastH = box.offsetHeight;
    // 触った窓を前へ。ピークは開くたびに重なり順を上げていくので、
    // これが無いとダイアログが下敷きのままになる。
    // 重なり順はオーバーレイ側に付ける — 箱は既にその重なり文脈の中にいて、
    // 箱の z-index を上げても外の窓は追い越せない。
    if (box._panelKey) window.raiseAbovePeeks?.(box.parentElement);
  });
  document.addEventListener('mouseup', () => {
    if (!box._panelKey || !box.offsetWidth) return; // 閉じている / パネル扱いでない
    if (box.offsetWidth !== lastW || box.offsetHeight !== lastH) { lastW = box.offsetWidth; lastH = box.offsetHeight; save(); }
  });

  handle.addEventListener('dblclick', () => {
    if (!box._panelKey) return;
    _resetPanelStyles(box); // パネル扱いは続けたいので、位置と大きさだけ戻す
    // 既定へ戻った寸法を「変更された」と誤検出して保存し直さないよう控えを更新する。
    lastW = box.offsetWidth; lastH = box.offsetHeight;
    try { localStorage.removeItem(_panelKey(box._panelKey)); } catch { /* ignore */ }
  });
}

// ===== 汎用テキスト入力モーダル =====
// showInputModal(title, placeholder, defaultVal, opts) → Promise<string|null>
// opts.code:      ソース行を編集する用途。等幅で枠を広げ、行頭の字下げも編集対象
//                 なので trim しない（既定の trim はグループ名などの短い入力向け）。
// opts.multiline: 1行入力を textarea に差し替える。Ctrl+Enter で確定、Enter は改行。
let _inputModalResolve = null;
let _inputModalCode = false;
let _inputModalMultiline = false;

// 今どちらの入力欄を使っているか。表示の切り替えは CSS 側 (.input-modal-multiline)。
function _inputModalField() {
  return id(_inputModalMultiline ? 'input-modal-ta' : 'input-modal-input');
}

function showInputModal(title, placeholder, defaultVal = '', opts = {}) {
  return new Promise(resolve => {
    // 既に開いているときは奪わない。背面を触れるようにした結果、開いたまま
    // 別の書き換えを始められるようになり、そのたびに書きかけが黙って
    // 消えていた（前の Promise も宙に浮いたままになる）。
    if (_inputModalResolve) {
      if (typeof st === 'function') st('入力中のダイアログがあります。先に確定するかキャンセルしてください');
      _inputModalField()?.focus();
      resolve(null);
      return;
    }
    _inputModalResolve = resolve;
    _inputModalCode = !!opts.code;
    _inputModalMultiline = !!opts.multiline;
    id('input-modal-title').textContent = title;
    const box = id('input-modal-box');
    box.classList.toggle('input-modal-code', _inputModalCode);
    box.classList.toggle('input-modal-multiline', _inputModalMultiline);
    // 1行入力の等幅化は textarea 側には要らない (元から等幅)。
    id('input-modal-input').classList.toggle('input-modal-input-code', _inputModalCode && !_inputModalMultiline);
    // コードを書く用途のときだけ背面を素通しにする。グループ名などの短い入力は
    // その場で完結するので、従来どおり前面で受け止める。
    id('input-modal').classList.toggle('input-modal-passthrough', _inputModalCode);
    const el = _inputModalField();
    el.placeholder = placeholder || '';
    el.value = defaultVal;
    id('input-modal').classList.add('open');
    // パネル化したダイアログ (ピークより前) から呼ばれても隠れないよう前へ出す。
    _raiseModal(id('input-modal'));
    if (_inputModalCode) {
      // 1行編集と複数行編集では欲しい大きさが違うので、記憶も分ける。
      const panelKey = 'input-modal-code' + (_inputModalMultiline ? '-block' : '');
      restorePanel(box, panelKey);
      makePanelDraggable(box, id('input-modal-title'), panelKey);
    } else {
      // コード用途で動かした位置・大きさが、グループ名入力などに残らないようにする
      // (同じ箱を使い回しているため、インライン指定を消さないと引き継がれる)。
      clearPanelGeom(box);
    }
    setTimeout(() => {
      el.focus();
      // 1行入力は「丸ごと打ち直す」のが普通なので全選択する。複数行は既存の
      // 内容に手を入れる用途なので、全選択したまま Tab や文字入力を受けると
      // 中身が消える。末尾にキャレットを置く。
      if (_inputModalMultiline) el.setSelectionRange(el.value.length, el.value.length);
      else el.select();
    }, 30);
  });
}

// 空白だけの入力は取り消し扱い。中身があるときだけ、code 用途では原文のまま返す。
function _inputModalValue() {
  const v = _inputModalField().value;
  if (!v.trim()) return null;
  return _inputModalCode ? v : v.trim();
}
// textarea の一部を、undo 履歴を保ったまま置き換える。
//
// value への代入はブラウザの undo 履歴を丸ごと捨てるので、字下げした瞬間に
// それまで打った内容を Ctrl+Z で戻せなくなる。選択してから execCommand で
// 差し替えると1回の編集として履歴に積まれる。非推奨 API だが、textarea の
// 履歴を保てる実用的な手段が他に無い。使えない環境では代入に落とす。
function _taReplace(ta, from, to, text, selStart, selEnd) {
  ta.setSelectionRange(from, to);
  let ok = false;
  try { ok = document.execCommand('insertText', false, text); } catch { ok = false; }
  if (!ok) {
    const v = ta.value;
    ta.value = v.slice(0, from) + text + v.slice(to);
  }
  ta.setSelectionRange(selStart, selEnd);
}

// textarea 内の Tab をフォーカス移動ではなく字下げ操作にする。
// 複数行を選択しているときは行ごとに字下げ・字上げする。選択を潰して
// タブ1文字に置き換えてしまうと、編集中の内容が消える。
// outdent は行頭からタブ1つ (無ければスペース最大4つ) を外す。
function _taIndent(ta, outdent) {
  const v = ta.value, start = ta.selectionStart, end = ta.selectionEnd;
  // 行頭で終わる選択は、その行を含める意図ではない (エディタ共通の作法)。
  const selEnd = end > start && v[end - 1] === '\n' ? end - 1 : end;
  const spansLines = v.slice(start, selEnd).includes('\n');
  // 選択を1つのタブで置き換えてよいのは、その選択が1行に収まっているときだけ。
  // 行頭で終わる選択 (selEnd !== end) は行単位の操作として扱う。
  if (!spansLines && !outdent && selEnd === end) { // 単純な字下げ挿入
    _taReplace(ta, start, end, '\t', start + 1, start + 1);
    return;
  }
  const from = v.lastIndexOf('\n', start - 1) + 1;  // 先頭行の行頭
  let to = v.indexOf('\n', selEnd);                 // 末尾行の行末
  if (to < 0) to = v.length;
  let headDelta = 0, totalDelta = 0;
  const orig = v.slice(from, to);
  const body = orig.split('\n').map((line, i) => {
    if (outdent) {
      const m = line.match(/^(\t| {1,4})/);
      if (!m) return line;
      if (i === 0) headDelta = -m[1].length;
      totalDelta -= m[1].length;
      return line.slice(m[1].length);
    }
    if (i === 0) headDelta = 1;
    totalDelta += 1;
    return '\t' + line;
  }).join('\n');
  if (body === orig) return; // 外す段が無い: 履歴も選択も動かさない
  const ns = Math.max(from, start + headDelta);
  _taReplace(ta, from, to, body, ns, Math.max(ns, end + totalDelta));
}

function _inputModalClose(val) {
  id('input-modal').classList.remove('open');
  _lowerModal(id('input-modal'));
  if (_inputModalResolve) { _inputModalResolve(val); _inputModalResolve = null; }
}
document.addEventListener('DOMContentLoaded', () => {
  id('input-modal-ok').onclick = () => _inputModalClose(_inputModalValue());
  id('input-modal-cancel').onclick = () => _inputModalClose(null);
  // stopPropagation は、背後のフローティング定義などが同じ Escape で
  // 一緒に閉じないようにするため（モーダルが最前面なので、ここで止めてよい）。
  id('input-modal-input').onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); _inputModalClose(_inputModalValue()); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _inputModalClose(null); }
  };
  id('input-modal-ta').onkeydown = e => {
    // Enter は改行なので、確定は Ctrl+Enter に寄せる (挿入ダイアログと同じ)。
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); _inputModalClose(_inputModalValue()); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); _inputModalClose(null); return; }
    if (e.key === 'Tab') { e.preventDefault(); _taIndent(e.target, e.shiftKey); }
  };
  id('input-modal').addEventListener('click', e => {
    // 複数行のときは背景クリックで閉じない。書きかけの数行を、外した
    // クリック1つで失うのは代償が大きすぎる (Esc とキャンセルは残る)。
    if (e.target === id('input-modal') && !_inputModalMultiline) _inputModalClose(null);
  });
});

// ===== 汎用 確認/通知 モーダル =====
// showConfirm(message, {okText, cancelText, danger}) → Promise<boolean>
// showAlert(message, {okText})                        → Promise<void>
//
// native confirm()/alert() 置換用。dark theme で UI 一貫性を保つ。
// Esc / 背景クリック = キャンセル相当、Enter = OK 相当。
let _gnDialogResolve = null;
// パネル化したダイアログはピークより前へ出る (z-index を大きく取る) ので、
// 答えを求めるモーダルはさらにその前へ出す必要がある。前に出さないと、
// パネルから開いた確認・入力が背後に隠れて操作できなくなる。
function _raiseModal(overlay) {
  if (overlay) window.raiseAbovePeeks?.(overlay);
}
function _lowerModal(overlay) {
  if (overlay) overlay.style.zIndex = '';
}

function _gnDialogClose(value) {
  id('gn-dialog').classList.remove('open');
  _lowerModal(id('gn-dialog'));
  if (_gnDialogResolve) { _gnDialogResolve(value); _gnDialogResolve = null; }
}
function showConfirm(message, opts = {}) {
  const { okText = 'OK', cancelText = 'キャンセル', danger = false } = opts;
  return new Promise(resolve => {
    _gnDialogResolve = resolve;
    id('gn-dialog-body').textContent = message;
    const ok = id('gn-dialog-ok');
    ok.textContent = okText;
    ok.classList.toggle('danger', danger);
    const cancel = id('gn-dialog-cancel');
    cancel.textContent = cancelText;
    cancel.style.display = '';
    id('gn-dialog').classList.add('open');
    _raiseModal(id('gn-dialog'));
    setTimeout(() => ok.focus(), 30);
  });
}
function showAlert(message, opts = {}) {
  const { okText = 'OK' } = opts;
  return new Promise(resolve => {
    // alert は値を返さないため resolve は引数無視
    _gnDialogResolve = () => resolve();
    id('gn-dialog-body').textContent = message;
    const ok = id('gn-dialog-ok');
    ok.textContent = okText;
    ok.classList.remove('danger');
    id('gn-dialog-cancel').style.display = 'none';
    id('gn-dialog').classList.add('open');
    _raiseModal(id('gn-dialog'));
    setTimeout(() => ok.focus(), 30);
  });
}
document.addEventListener('DOMContentLoaded', () => {
  id('gn-dialog-ok').onclick = () => _gnDialogClose(true);
  id('gn-dialog-cancel').onclick = () => _gnDialogClose(false);
  id('gn-dialog').addEventListener('click', e => {
    if (e.target === id('gn-dialog')) _gnDialogClose(false);
  });
  document.addEventListener('keydown', e => {
    const dlg = id('gn-dialog');
    if (!dlg.classList.contains('open')) return;
    if (e.key === 'Escape') { e.preventDefault(); _gnDialogClose(false); }
    // Enter は ok/cancel ボタンに focus が当たっていれば native click が拾うので
    // global handler では拾わない (二重発火防止)
  });
});
