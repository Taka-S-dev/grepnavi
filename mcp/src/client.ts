// grepnavi HTTP API client. Bridge は dumb pipe に徹するため、ここでは
// ロジックを置かず、API のシェイプそのままを通す。
//
// 例外: ノード追加直後の memo セットだけは 2-step を畳んで 1 ツール化している
// (POST /api/graph/node → PUT /api/graph/node/<id> 内部 chain)。AI に POST+PUT を
// 順序付きで呼ばせるのは事故が多いため bridge 側で吸収する。

import { randomBytes } from "node:crypto";

/** /api/root が返す調査ダイジェスト。前回の続きを1コールで把握するためのもの。 */
export interface GraphDigest {
  tree: string;
  description?: string;
  trees: number;
  nodes: number;
  unverified: number;
  line_memos: number;
  range_memos: number;
  roots?: Array<{
    id: string;
    label: string;
    file?: string;
    line?: number;
    memo?: string;
    children?: number;
  }>;
  /** 起点を打ち切ったときだけ入る総数。あること自体が「全部ではない」の合図。 */
  roots_total?: number;
}

export interface DefHit {
  file: string;
  line: number;
  text: string;
  /** シンボル名。名前で検索する grepnavi_symbol_search でだけ返る。 */
  name?: string;
  kind: string;
  engine?: string;
  likely_trivial?: boolean;
  in_caller_subtree?: boolean;
}

export interface CallSite {
  func: string;
  file: string;
  line: number;
  call_line: number;
  indirect: boolean;
  /** 呼び出し行のソース (/api/callers が返す)。 */
  text?: string;
}

/** /api/callees の 1 件。indirect は `s->method->ssl_read(` のようなメンバ呼び出し。 */
export interface RawCallee {
  name: string;
  call_line: number;
  kind?: string;
  text?: string;
  indirect?: boolean;
  /** メンバの持ち主の式 (`s->method`)。戻り値のメンバなど名前で追えない形では無い。 */
  receiver?: string;
}

export interface SearchMatch {
  file: string;
  line: number;
  col: number;
  text: string;
  kind?: string;
  snippet?: Array<{ line: number; text: string; is_match: boolean }>;
  non_utf8?: boolean;
  enclosing_function?: { name: string; start_line: number };
}

export interface Symbol {
  name: string;
  detail: string;
  start_line: number;
  end_line: number;
}

export interface GraphNode {
  id: string;
  match: { file: string; line: number; col?: number; text?: string };
  label: string;
  memo?: string;
  tags?: string[];
  badge_color?: string;
  badge_text?: string;
  children: string[];
}

// MemoCategory: memo の意味分類。
// - "draft" : AI が雑に貼って後で削除候補。bridge default。
// - "ok"    : 確認済み・安全。
// - "warn"  : 注意。
// - "error" : バグ・危険。
// - "note"  : 一般メモ。GUI default。
export type MemoCategory = "draft" | "ok" | "warn" | "error" | "note";

// MemoSource: 誰が memo を付けたか。
// - "ai"   : MCP bridge 経由 (= AI)。bridge が自動セット。
// - "user" : GUI からの手動操作。
export type MemoSource = "ai" | "user";

export interface RangeMemo {
  id: string;
  file: string;
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  memo: string;
  category?: MemoCategory;
  source?: MemoSource;
}

// TreeInfo はノードを足したタブ。created はその呼び出しで作られたか。
export interface TreeInfo {
  id: string;
  name: string;
  created: boolean;
}

export interface GraphResponse {
  id: string;
  name: string;
  nodes: Record<string, GraphNode>;
  edges: Array<{ id: string; from: string; to: string; label: string }>;
  root_dir: string;
  root_order?: string[];
  active_tree_id?: string;
  trees?: Array<{ id: string; name: string; node_count: number }>;
  line_memos?: Record<string, string>;
  line_memo_categories?: Record<string, string>;
  line_memo_sources?: Record<string, string>;
  range_memos?: RangeMemo[];
  bookmarks?: Record<string, string>;
  insertions?: Insertion[];
}

// Insertion はデバッグ行1件。id ("GN9") はテンプレの {tag} としてソースに
// 焼き込まれるので、プログラムや実機が吐いた出力に出てきた id から、
// それがどのファイルの何行目かをこの記録で引ける。
export interface Insertion {
  id: string;
  file: string;
  sites: Array<{ line: number; text: string }>;
  group?: string;
  kind?: string;
  /** "" = GUI が入れた、"mcp" = エージェントが入れた。サーバが要求を見て決める。 */
  source?: string;
  enabled: boolean;
  created_at: string;
}

// kept_not_yours は同じグループに人が足していた分。黙って消さずに残した件数。
export interface RemoveGroupResult {
  removed: string[];
  skipped: Array<{ id: string; reason: string }>;
  kept_not_yours?: number;
}

// referenceParams は /api/references のクエリを組む。
// 絞り込みと代入判定はサーバー側で掛ける。手元で絞ると、上限で切られて
// 取ってこなかった範囲は最初から候補に入らない（linux の ret は参照が 60 万件
// あり、返るのは先頭の一部でしかない）。渡し忘れると、その事実に気づけないまま
// 「これで全部」と読める一覧が返る。
export interface StateSummary {
  var: string;
  root: string;
  family: string;
  states: string[];
  funcs: string[];
  from: Array<{
    from: string;
    edges: Array<{ to: string; fn: number; kind?: string; lines: number[]; via?: string; fell_through?: boolean }>;
  }>;
  total: number;
  unknown_from: number;
  unreached?: string[];
}

export interface RefGroups {
  group: string[];
  root: string;
  groups: Array<{
    key: string;
    count: number;
    sample?: string[];
    sub?: Array<{ key: string; file?: string; lines: number[] }>;
  }>;
  total: number;
  truncated: boolean;
}

export function referenceParams(
  word: string,
  opts: { dir?: string; limit?: number; assign?: boolean; filter?: string } = {},
): string {
  const params = new URLSearchParams({ word });
  if (opts.dir) params.set("dir", opts.dir);
  if (opts.limit) params.set("limit", String(opts.limit));
  if (opts.assign) params.set("assign", "1");
  if (opts.filter) params.set("filter", opts.filter);
  return params.toString();
}

export class GrepnaviError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = "GrepnaviError";
  }
}

// memo に verify-status tag が無ければ [未確認] を自動付与する。
// AI が grepnavi_func_body 等で関数を読まずに想像で memo 書いた事故 (再発多数) を
// 「description で nudge」だけでは止められなかったので、bridge 側で構造的に強制する。
// 認識済みタグ (verified / unverified / 確認済 / 推測 / 未確認 / 読了 / 未読 / inferred)
// で始まる memo はそのまま通す。AI が verify したと主張するなら [verified] / [確認済] を
// 明示すれば auto-prefix されない。idempotent (2 回掛けても同じ)。
const MEMO_TAG_RE = /^\s*\[\s*(verified|unverified|inferred|確認済|推測|未確認|読了|未読)\s*\]/i;

export function annotateMemo(memo: string | undefined): string | undefined {
  if (memo === undefined || memo === null) return memo;
  if (!memo.trim()) return memo;
  if (MEMO_TAG_RE.test(memo)) return memo;
  return `[未確認] ${memo}`;
}

// definition の hit を kind の有用性順で score 付け。
// func (実装) > define (マクロ) > typedef (型 alias) > その他 (struct/enum/union/member 等)
export function kindRankScore(kind: string | undefined | null): number {
  if (!kind) return 0;
  if (kind === "func") return 100;
  if (kind === "define") return 50;
  if (kind === "typedef") return 30;
  return 0;
}

// likelyTrivial: ヒューリスティックで「汎用プリミティブ」を判定する。
// 除外せずフラグだけ surface して、AI が「これは深追い不要」と即断できるようにする。
// Linux kernel 寄りだが memcpy/printk 等は generic C にも効く。
const TRIVIAL_NAME_PATTERNS = [
  /^(le|be)\d+_to_cpu(p|s)?$/i,
  /^cpu_to_(le|be)\d+(p|s)?$/i,
  /^(spin|raw_spin|mutex|rwlock|rwsem|down|up)_(lock|unlock|trylock|init|destroy|read|write)/,
  /^(atomic|atomic64|refcount|kref)_/,
  /^(READ_ONCE|WRITE_ONCE|smp_(mb|rmb|wmb)|barrier|likely|unlikely|container_of)$/,
  /^(IS_ERR|PTR_ERR|ERR_PTR|IS_ERR_OR_NULL)$/,
  /^(memcpy|memset|memcmp|memmove|memchr|memscan)$/,
  /^(strcpy|strncpy|strcmp|strncmp|strlen|strchr|strstr|strdup|strlcpy|strscpy)$/,
  /^(printk|pr_(emerg|alert|crit|err|warn|notice|info|debug|cont)(_client|_ratelimited)?)$/,
  /^(dev_(emerg|alert|crit|err|warn|notice|info|dbg))$/,
  /^(kmalloc|kzalloc|kfree|vmalloc|vfree|kmem_cache_(alloc|free|create))/,
  /^(local_irq_(enable|disable|save|restore)|preempt_(enable|disable))/,
  /^(rcu_(read_lock|read_unlock|dereference|assign_pointer))/,
  /^(min|max|min_t|max_t|clamp|clamp_t|swap|abs)$/,
  /^(EXPORT_SYMBOL(_GPL)?|MODULE_(LICENSE|AUTHOR|DESCRIPTION))$/,
];
const TRIVIAL_PATH_PATTERNS = [
  /\/kernel\/locking\//,
  /\/include\/(linux|asm-generic|asm)\/atomic/,
  /\/lib\/(string|printf|vsprintf|kasprintf|errno)\.c/,
];

export function likelyTrivial(name: string, defFile?: string): boolean {
  if (TRIVIAL_NAME_PATTERNS.some((re) => re.test(name))) return true;
  if (defFile) {
    const norm = defFile.replace(/\\/g, "/");
    if (TRIVIAL_PATH_PATTERNS.some((re) => re.test(norm))) return true;
  }
  return false;
}

// inCallerSubtree: def file が caller と「同じ subsystem」にあるか。
// 「先頭 2 階層比較」だと /abs プレフィックスが共通な絶対パスで誤判定するので、
// caller_dir と def_dir が互いに包含関係 (一方が他方の prefix) かどうかで判定する。
//
// 例: caller=fs/ceph/quota.c, def=fs/ceph/super.c       → true (同じ dir)
//     caller=fs/ceph/quota.c, def=fs/ceph/include/h.h    → true (def が caller dir 配下)
//     caller=fs/ceph/sub/x.c, def=fs/ceph/super.c        → true (caller が def dir 配下)
//     caller=fs/ceph/quota.c, def=fs/btrfs/super.c       → false (兄弟 subsystem)
//     caller=fs/ceph/quota.c, def=arch/x86/asm/spin.h    → false
// caller_file が無ければ false (情報不足で判断不能)。
export function inCallerSubtree(defFile: string, callerFile?: string): boolean {
  if (!callerFile || !defFile) return false;
  const dir = (p: string) =>
    p.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  const callerDir = dir(callerFile);
  const defDir = dir(defFile);
  if (!callerDir || !defDir) return false; // root 直下のファイルは subsystem 判定不能
  return (
    defDir === callerDir ||
    defDir.startsWith(callerDir + "/") ||
    callerDir.startsWith(defDir + "/")
  );
}

export class GrepnaviClient {
  // grepnavi が現在見ている root の絶対パス。最初の readFile / resolvePath で fetch。
  // session 内で root が変わるケースは稀 (変えるなら Claude Code を restart する運用前提)。
  private cachedRoot: string | null = null;

  constructor(private readonly baseUrl: string) {}

  // allowStatus は「エラーではなく意味のある応答」として扱うステータス。
  // 参照マップの 409（未生成）のように、本文を読んで案内したいものに使う。
  private async req(
    path: string,
    init?: RequestInit,
    opts: { allowStatus?: number[] } = {},
  ): Promise<Response> {
    const url = this.baseUrl + path;
    try {
      const r = await fetch(url, init);
      if (!r.ok && !(opts.allowStatus || []).includes(r.status)) {
        const body = await r.text().catch(() => "");
        throw new GrepnaviError(
          `grepnavi ${path} returned HTTP ${r.status}${body ? `: ${body.slice(0, 300)}` : ""}`,
        );
      }
      return r;
    } catch (err) {
      if (err instanceof GrepnaviError) throw err;
      // fetch failed は cause を見ないと原因が分からないので展開する
      const code = (err as { cause?: { code?: string } })?.cause?.code;
      const hint =
        code === "ECONNREFUSED"
          ? ` — grepnavi が ${this.baseUrl} で起動していない可能性。'go run .' で起動しているか、GREPNAVI_URL の port が合っているか確認してください。`
          : code === "ENOTFOUND"
            ? ` — ホスト名を解決できません (${this.baseUrl})。`
            : code === "ETIMEDOUT"
              ? ` — タイムアウト。grepnavi が応答していません。`
              : "";
      throw new GrepnaviError(
        `fetch ${url} failed (${code ?? (err as Error)?.message ?? "unknown"})${hint}`,
        err,
      );
    }
  }

  // 参照マップ。UI 用の応答は openssl 全域で 47 KB あるので brief で受ける。
  // 未生成なら 409 が返る（数十秒の生成をエージェントの判断で始めさせない）。
  async structure(opts: { focus?: string; top?: number } = {}): Promise<{
    built: boolean;
    root?: string;
    map?: unknown;
    stale?: boolean;
    status?: unknown;
  }> {
    const q = new URLSearchParams({ brief: "1" });
    if (opts.focus) q.set("focus", opts.focus);
    if (opts.top) q.set("top", String(opts.top));
    const r = await this.req(`/api/structure?${q}`, undefined, { allowStatus: [409] });
    const d = (await r.json()) as Record<string, unknown>;
    if (r.status === 409) {
      return { built: false, root: d.root as string, status: d.status };
    }
    return { built: true, root: d.root as string, map: d.map, stale: d.stale as boolean };
  }

  async root(): Promise<{ root: string; index?: unknown; graph?: GraphDigest; exclude?: string[] }> {
    const r = await this.req("/api/root");
    return (await r.json()) as { root: string; index?: unknown; graph?: GraphDigest; exclude?: string[] };
  }

  // 相対パスを grepnavi root と join して絶対化する。Windows / POSIX どちらの root でも
  // forward slash 統一で結合する (grepnavi の os.Stat は両方受け付ける)。
  async resolvePath(file: string): Promise<string> {
    const isAbs = /^([a-zA-Z]:[\\/]|[\\/])/.test(file);
    if (isAbs) return file;
    if (!this.cachedRoot) this.cachedRoot = (await this.root()).root;
    const r = this.cachedRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    return r + "/" + file.replace(/\\/g, "/").replace(/^\/+/, "");
  }

  // file は相対でも絶対でも受け付ける (相対は root と join)。range 省略 = 全行。
  // grepnavi が file 不在で 500 を返した場合は root を含む hint を error に上乗せする
  // (AI の CWD と grepnavi root が違う典型ミスを 1 回で回復させるため)。
  async readFile(
    file: string,
    opts: { startLine?: number; endLine?: number } = {},
  ): Promise<{
    file: string;
    total_lines: number;
    start: number;
    end: number;
    lines: string[];
  }> {
    const resolved = await this.resolvePath(file);
    const params = new URLSearchParams({ file: resolved });
    let r: Response;
    try {
      r = await this.req("/api/file?" + params.toString());
    } catch (err) {
      if (
        err instanceof GrepnaviError &&
        (err.message.includes("no such file") || err.message.includes("HTTP 500"))
      ) {
        const root = this.cachedRoot ?? "(unknown — call grepnavi_root)";
        throw new GrepnaviError(
          `${err.message}\n\nHint: '${file}' resolved to '${resolved}' but the file was not found. ` +
            `grepnavi root is '${root}'. Relative paths are joined with this root, NOT your working directory. ` +
            `Use grepnavi_definition / grepnavi_callers / grepnavi_callees to discover the correct file path.`,
          err,
        );
      }
      throw err;
    }
    const text = await r.text();
    // grepnavi は最後の \n を出さない (Join with \n) ので split がそのまま行数になる
    const allLines = text.length === 0 ? [] : text.split("\n");
    const total = allLines.length;
    let start = opts.startLine ?? 1;
    let end = opts.endLine ?? total;
    if (start < 1) start = 1;
    if (end > total) end = total;
    if (start > end) {
      throw new GrepnaviError(
        `Invalid range: start_line (${start}) > end_line (${end}). File has ${total} lines.`,
      );
    }
    return {
      file: resolved,
      total_lines: total,
      start,
      end,
      lines: allLines.slice(start - 1, end),
    };
  }

  async definition(
    word: string,
    opts: { file?: string; dir?: string } = {},
  ): Promise<{ hits: DefHit[]; hint?: string }> {
    const params = new URLSearchParams({ word });
    if (opts.file) params.set("file", opts.file);
    if (opts.dir) params.set("dir", opts.dir);
    const r = await this.req("/api/definition?" + params.toString());
    const hits = (await r.json()) as DefHit[];
    const hint = r.headers.get("x-definition-hint") || undefined;
    // 各 hit に likely_trivial / in_caller_subtree フラグ付与 (除外せずに AI 判断材料)
    const enriched = hits.map((h) => ({
      ...h,
      likely_trivial: likelyTrivial(word, h.file),
      in_caller_subtree: inCallerSubtree(h.file, opts.file),
    }));
    // grepnavi の生 order は engine (gtags/ctags/rg) 依存で予測しづらく、
    // enum_member 等が上位に来ると AI が誤った行番号を pick する事故が起きる。
    // bridge 側で kind 優先ソート (func > define > typedef > その他) で正規化。
    return {
      hits: enriched.sort((a, b) => kindRankScore(b.kind) - kindRankScore(a.kind)),
      hint,
    };
  }

  // /api/references は word が使われている箇所を返す（呼び出しに限らない）。
  // groupReferences は参照をまとめた形で取る。参照が多い語は1件ずつだと
  // 受け取る側が読めない（openssl の hand_state は代入だけで 19.3 KB あり、
  // 大きすぎて読めず素の grep へ落ちた）。代入値でまとめれば読める大きさになり、
  // しかも表示上限で切られずに全件を数えた分布が返る。
  // stateTransitions は状態変数の遷移を、遷移元ごとに畳んだ形で取る。
  // 生のまま返すと openssl の hand_state で 34.8 KB あり、受け取る側が読めない。
  async stateTransitions(
    v: string,
    opts: { dir?: string; glob?: string } = {},
  ): Promise<StateSummary> {
    const params = new URLSearchParams({ var: v, summary: "1" });
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.glob) params.set("glob", opts.glob);
    const r = await this.req("/api/state-machine?" + params.toString());
    const d = (await r.json()) as { summary: StateSummary };
    return d.summary;
  }

  async groupReferences(
    word: string,
    by: string,
    opts: { dir?: string; filter?: string; assign?: boolean; sample?: number } = {},
  ): Promise<RefGroups> {
    const params = new URLSearchParams({ word, group: by });
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.filter) params.set("filter", opts.filter);
    if (opts.assign) params.set("assign", "1");
    if (opts.sample !== undefined) params.set("sample", String(opts.sample));
    const r = await this.req("/api/references?" + params.toString());
    return (await r.json()) as RefGroups;
  }

  async references(
    word: string,
    opts: { dir?: string; limit?: number; assign?: boolean; filter?: string } = {},
  ): Promise<{
    refs: Array<{ file: string; line: number; text: string; func?: string }>;
    engine: string;
    truncated: boolean;
    hint?: string;
  }> {
    const r = await this.req("/api/references?" + referenceParams(word, opts));
    return {
      refs: (await r.json()) as Array<{ file: string; line: number; text: string; func?: string }>,
      engine: r.headers.get("X-Engine") || "",
      truncated: r.headers.get("X-Truncated") === "true",
      // 0 件のとき、サーバーが理由を特定できていればそれを渡す。
      // 「見つからない」と「dir が存在しない」を取り違えると、呼び出し側は
      // 同じ失敗を繰り返す
      hint: r.headers.get("X-Reference-Hint") || undefined,
    };
  }

  // /api/ifdef-stack は file:line を囲む #ifdef / #if の入れ子を返す。
  async ifdefStack(
    file: string,
    line: number,
  ): Promise<Array<{ line: number; directive: string; condition: string }>> {
    const params = new URLSearchParams({ file, line: String(line) });
    const r = await this.req("/api/ifdef-stack?" + params.toString());
    return (await r.json()) as Array<{ line: number; directive: string; condition: string }>;
  }

  async callers(
    word: string,
    opts: { dir?: string; glob?: string } = {},
  ): Promise<CallSite[]> {
    return (await this.callersWithMeta(word, opts)).sites;
  }

  // callersWithMeta は結果に加えて engine と打ち切り有無を返す。
  // rg 経路は上限で切られることがあり、黙って切ると呼び出し側が
  // 「これで全部」と誤解するため、明示的に伝える。
  async callersWithMeta(
    word: string,
    opts: { dir?: string; glob?: string } = {},
  ): Promise<{ sites: CallSite[]; engine: string; truncated: boolean }> {
    const params = new URLSearchParams({ word });
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.glob) params.set("glob", opts.glob);
    const r = await this.req("/api/callers?" + params.toString());
    return {
      sites: (await r.json()) as CallSite[],
      engine: r.headers.get("X-Engine") || "",
      truncated: r.headers.get("X-Truncated") === "true",
    };
  }

  // /api/callees は (file, line) で「その関数定義の中から呼ばれる識別子と呼び出し行」を返す。
  // 新しい server は [{name, call_line}]、古い server は []string を返すので両形式を吸収する
  // (古い server に当たっても crash させない)。
  async callees(file: string, line: number): Promise<RawCallee[]> {
    const params = new URLSearchParams({ file, line: String(line) });
    const r = await this.req("/api/callees?" + params.toString());
    const data = (await r.json()) as unknown;
    if (!Array.isArray(data)) return [];
    return data.map((c) => (typeof c === "string" ? { name: c, call_line: 0 } : (c as RawCallee)));
  }

  // tree を渡すと、そのタブの中身をアクティブを変えずに読む
  async graph(tree?: string): Promise<GraphResponse> {
    const r = await this.req("/api/graph" + (tree ? "?tree=" + encodeURIComponent(tree) : ""));
    return (await r.json()) as GraphResponse;
  }

  // 挿入・撤去はサーバ側が -mcp-insert で opt-in していなければ 403 を返す。
  // ブリッジ側では判定しない（起動フラグを知っているのはサーバだけ）。
  async insertDebugLines(args: {
    file: string;
    line: number;
    lines: string[];
    group: string;
  }): Promise<{ insertion: Insertion }> {
    const r = await this.req("/api/insertions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    return (await r.json()) as { insertion: Insertion };
  }

  async removeDebugLine(id: string): Promise<unknown> {
    const r = await this.req(`/api/insertions/${encodeURIComponent(id)}`, { method: "DELETE" });
    return await r.json();
  }

  async removeDebugLineGroup(group: string): Promise<RemoveGroupResult> {
    const r = await this.req("/api/insertions/removeall", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group }),
    });
    return (await r.json()) as RemoveGroupResult;
  }

  async addNode(args: {
    file: string;
    line: number;
    text?: string;
    label?: string;
    parent_id?: string;
    edge_label?: string;
    memo?: string;
    tags?: string[];
    badge_color?: string;
    badge_text?: string;
    client_node_id?: string;
    tree?: string;
  }): Promise<{ node: GraphNode; edge: unknown; tree?: TreeInfo }> {
    // Match.ID が空だと Store.AddNode で全件同一 ID 扱いになるので、
    // 呼び出し元が client_node_id を渡してきた場合はそれを使い、無ければ生成する。
    // 同じ ID で 2 回呼ぶと server 側 AddNode は dedup して既存を返す (idempotent)。
    const id = args.client_node_id ?? randomBytes(8).toString("hex");
    const body = {
      match: {
        id,
        file: args.file,
        line: args.line,
        col: 0,
        text: args.text ?? "",
        kind: "",
        snippet: [],
        ifdef_stack: [],
        query: "",
      },
      parent_id: args.parent_id ?? "",
      edge_label: args.edge_label ?? "ref",
      label: args.label ?? "",
      tree: args.tree ?? "",
    };
    const r = await this.req("/api/graph/node", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const created = (await r.json()) as { node: GraphNode; edge: unknown; tree?: TreeInfo };
    // POST だけでは設定できないフィールド (memo / tags / badge) があれば PUT で追補。
    // 失敗しても node 自体は残るが、「失敗が分からないまま設定落ち」が一番見落としやすいので fail-fast。
    const followup: Parameters<GrepnaviClient["updateNode"]>[1] = {};
    if (args.memo && args.memo.length > 0) followup.memo = annotateMemo(args.memo);
    if (args.tags && args.tags.length > 0) followup.tags = args.tags;
    if (args.badge_color) followup.badge_color = args.badge_color;
    if (args.badge_text) followup.badge_text = args.badge_text;
    if (Object.keys(followup).length > 0) {
      const updated = await this.updateNode(created.node.id, followup);
      return { node: updated, edge: created.edge, tree: created.tree };
    }
    return created;
  }

  async renameTree(id: string, name: string): Promise<GraphResponse> {
    const r = await this.req("/api/trees/" + encodeURIComponent(id), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    return (await r.json()) as GraphResponse;
  }

  async updateNode(
    id: string,
    fields: {
      label?: string;
      memo?: string;
      badge_color?: string;
      badge_text?: string;
      line?: number;
      tags?: string[];
    },
  ): Promise<GraphNode> {
    // memo を annotate (addNode 経由で既に tag 済の場合は idempotent でそのまま)
    const payload =
      fields.memo !== undefined
        ? { ...fields, memo: annotateMemo(fields.memo) }
        : fields;
    const r = await this.req("/api/graph/node/" + encodeURIComponent(id), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return (await r.json()) as GraphNode;
  }

  async deleteNode(id: string): Promise<void> {
    await this.req("/api/graph/node/" + encodeURIComponent(id), { method: "DELETE" });
  }

  async moveNode(
    nodeId: string,
    newParentId: string,
    edgeLabel?: string,
  ): Promise<unknown> {
    const r = await this.req("/api/graph/reparent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        node_id: nodeId,
        new_parent_id: newParentId,
        edge_label: edgeLabel ?? "ref",
      }),
    });
    return await r.json();
  }

  async search(opts: {
    pattern: string;
    dir?: string;
    glob?: string;
    case?: boolean;
    word?: boolean;
    regex?: boolean;
    encoding?: string;
    limit?: number;
    offset?: number;
    context?: number;
  }): Promise<{
    matches: SearchMatch[];
    count: number;
    has_more?: boolean;
    next_offset?: number;
    hint?: string;
  }> {
    const params = new URLSearchParams({ q: opts.pattern });
    if (opts.dir) params.set("dir", opts.dir);
    if (opts.glob) params.set("glob", opts.glob);
    if (opts.case) params.set("case", "1");
    if (opts.word) params.set("word", "1");
    if (opts.regex) params.set("regex", "1");
    // 文脈行は1件あたり最大 8 行。画面で読むには要るが、機械が受け取ると
    // 効かない容量になる（150 件引くと応答の大半が文脈行で占められる）
    if (opts.context !== undefined) params.set("context", String(opts.context));
    if (opts.encoding) params.set("enc", opts.encoding);
    if (opts.limit && opts.limit > 0) params.set("limit", String(opts.limit));
    if (opts.offset && opts.offset > 0) params.set("offset", String(opts.offset));
    const r = await this.req("/api/search?" + params.toString());
    return (await r.json()) as {
      matches: SearchMatch[];
      count: number;
      has_more?: boolean;
      next_offset?: number;
      hint?: string;
    };
  }

  async symbolSearch(
    pattern: string,
    opts: { kind?: string; case?: boolean; limit?: number } = {},
  ): Promise<{ symbols: DefHit[]; count: number; truncated?: boolean; hint?: string }> {
    const params = new URLSearchParams({ pattern });
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.case) params.set("case", "1");
    if (opts.limit && opts.limit > 0) params.set("limit", String(opts.limit));
    const r = await this.req("/api/symbol-search?" + params.toString());
    return (await r.json()) as {
      symbols: DefHit[];
      count: number;
      truncated?: boolean;
      hint?: string;
    };
  }

  // funcBodyBlocks は関数全体ではなく、指定した行を囲む case ブロックだけ取る。
  // 遷移関数は巨大な switch で、確かめたいのはその中の1つの case だけのことが多い。
  async funcBodyBlocks(
    file: string,
    line: number,
    opts: { at?: number[]; containing?: string },
  ): Promise<{ blocks: Array<{ label?: string; start_line: number; end_line: number; body: string }> }> {
    const params = new URLSearchParams({ file, line: String(line) });
    if (opts.at?.length) params.set("at", opts.at.join(","));
    else if (opts.containing) params.set("containing", opts.containing);
    const r = await this.req("/api/func-body?" + params.toString());
    return (await r.json()) as { blocks: Array<{ label?: string; start_line: number; end_line: number; body: string }> };
  }

  async funcBody(
    file: string,
    line: number,
  ): Promise<{ body: string; start_line: number; end_line: number }> {
    const params = new URLSearchParams({ file, line: String(line) });
    const r = await this.req("/api/func-body?" + params.toString());
    return (await r.json()) as { body: string; start_line: number; end_line: number };
  }

  async symbols(file: string): Promise<Symbol[]> {
    const params = new URLSearchParams({ file });
    const r = await this.req("/api/symbols?" + params.toString());
    return (await r.json()) as Symbol[];
  }

  // /api/editor-state は browser の Monaco editor 現在状態 (active_file,
  // cursor, selection, viewport) を返す snapshot 系。古い grepnavi binary
  // (このエンドポイント未実装) は 404 を返すため、それは特別扱いして
  // bridge 側で空 state + 警告メッセージに正規化する。
  async editorState(): Promise<{
    fresh: boolean;
    last_updated_ms_ago: number;
    root?: string;
    active_file?: string;
    cursor?: { line: number; column: number };
    selection?: {
      start_line: number;
      start_column: number;
      end_line: number;
      end_column: number;
    };
    viewport?: { top_line: number; bottom_line: number };
    server_supported?: boolean;
    error_hint?: string;
  }> {
    try {
      const r = await this.req("/api/editor-state");
      const data = (await r.json()) as Record<string, unknown>;
      return { server_supported: true, ...data } as ReturnType<GrepnaviClient["editorState"]> extends Promise<infer T> ? T : never;
    } catch (err) {
      if (err instanceof GrepnaviError && /HTTP 404/.test(err.message)) {
        return {
          fresh: false,
          last_updated_ms_ago: -1,
          server_supported: false,
          error_hint:
            "The running grepnavi binary predates /api/editor-state. Ask the user to rebuild and restart grepnavi, then retry; meanwhile fall back to asking for file:line directly.",
        };
      }
      throw err;
    }
  }

  // memo は line_memos / range_memos / bookmarks の 3 つを 1 つの PUT で全置換する
  // API なので、bridge 側で「現在値を fetch → 差分 merge → PUT」を畳む。
  // GUI が同時編集していた場合、bridge と GUI の間で短い race window があるが、
  // 双方が memos.updated SSE で再ロードするので最終状態は収束する想定。
  async writeMemos(
    line_memos: Record<string, string>,
    range_memos: RangeMemo[],
    bookmarks: Record<string, string>,
    line_memo_categories?: Record<string, string>,
    line_memo_sources?: Record<string, string>,
  ): Promise<void> {
    await this.req("/api/graph/memos", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        line_memos,
        line_memo_categories,
        line_memo_sources,
        range_memos,
        bookmarks,
      }),
    });
  }
}
