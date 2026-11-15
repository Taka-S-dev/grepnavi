package graph

import (
	"crypto/rand"
	"encoding/hex"
	"time"
)

// IfdefFrame は #ifdef/#ifndef/#if などの1段分の条件コンパイルブロックを表す。
type IfdefFrame struct {
	Line      int    `json:"line"`
	Directive string `json:"directive"`
	Condition string `json:"condition"`
	Active    bool   `json:"active"`
}

// Match は ripgrep の1件のマッチ結果。
type Match struct {
	ID         string        `json:"id"`
	File       string        `json:"file"`
	Line       int           `json:"line"`
	Col        int           `json:"col"`
	Text       string        `json:"text"`
	Kind       string        `json:"kind"` // "func" / "define" / "struct" / "enum" / "typedef" / ""
	Snippet    []SnippetLine `json:"snippet"`
	IfdefStack []IfdefFrame  `json:"ifdef_stack"`
	Query      string        `json:"query"`
	NonUTF8    bool          `json:"non_utf8,omitempty"` // ripgrep が UTF-8 として復号できず SJIS/EUC-JP フォールバックを使用
	// マッチ行を含む関数（C 系ファイルのみ・特定できた場合のみ）。
	// AI クライアントが「どの関数内のヒットか」を読み取り、関数単位で
	// グループ化してから本体を読めるようにする。
	EnclosingFunc *EnclosingFunc `json:"enclosing_function,omitempty"`
}

// EnclosingFunc は検索ヒットを含む関数の名前と開始行。
type EnclosingFunc struct {
	Name      string `json:"name"`
	StartLine int    `json:"start_line"`
}

// SnippetLine はスニペットの1行。
type SnippetLine struct {
	Line    int    `json:"line"`
	Text    string `json:"text"`
	IsMatch bool   `json:"is_match"`
}

// DefOverride は call ↔ def sync 装飾の参照先を手動で上書きする値。
// 関数名からの自動解決 (frontend resolveNodeDef) が誤ったヒットを返すケース
// (同名関数が複数 / 識別子抽出のミス) のための救済 path。
// 設定時は frontend が自動解決をスキップして直接この file:line を使う。
type DefOverride struct {
	File string `json:"file"`
	Line int    `json:"line"`
}

// DefRef は /api/definition の解決結果を node に永続キャッシュする値。
// ctags/gtags index 再生成時に全 node 分が一括 clear される (DefOverride は不変)。
type DefRef struct {
	File string `json:"file"`
	Line int    `json:"line"`
}

// Node はグラフ上の1ノード。
type Node struct {
	ID          string       `json:"id"`
	Match       Match        `json:"match"`
	Label       string       `json:"label"`
	Memo        string       `json:"memo"`
	Tags        []string     `json:"tags"`
	PosX        float64      `json:"pos_x"`
	PosY        float64      `json:"pos_y"`
	Expanded    bool         `json:"expanded"`
	Children    []string     `json:"children"`
	BadgeColor  string       `json:"badge_color,omitempty"` // バッジの色（例: "#e05252"）
	BadgeText   string       `json:"badge_text,omitempty"`  // バッジのテキスト（省略可）
	DefOverride *DefOverride `json:"def_override,omitempty"`
	Def         *DefRef      `json:"def,omitempty"`
}

// Edge はノード間の有向エッジ。
type Edge struct {
	ID    string `json:"id"`
	From  string `json:"from"`
	To    string `json:"to"`
	Label string `json:"label"`
}

// Tree はプロジェクト内の1調査ツリー。
type Tree struct {
	ID        string           `json:"id"`
	Name      string           `json:"name"`
	Nodes     map[string]*Node `json:"nodes"`
	Edges     []*Edge          `json:"edges"`
	RootOrder []string         `json:"root_order,omitempty"`
	CreatedAt time.Time        `json:"created_at"`
	UpdatedAt time.Time        `json:"updated_at"`
}

// Category / Source は line memo / range memo の分類軸。
// Category: "draft" / "ok" / "warn" / "error" / "note" / "" (未設定)
// Source:   "ai" / "user" / "" (未設定 = 旧データ互換、user 扱い)
//
// LineMemoCategories / LineMemoSources / LineMemoTexts は LineMemos と key 共通 ("file::line") で
// 並列に保持する。値が空 / map に key 無し なら未設定扱い。
// 構造体化せず並列 map にした理由: 既存 graph.json との後方互換 (旧 grepnavi
// でも読み書き可能) と、フィールド追加の容易さ。

// RangeMemo は範囲メモの1件分。
type RangeMemo struct {
	ID        string `json:"id"`
	File      string `json:"file"`
	StartLine int    `json:"start_line"`
	StartCol  int    `json:"start_col"`
	EndLine   int    `json:"end_line"`
	EndCol    int    `json:"end_col"`
	Memo      string `json:"memo"`
	Category  string `json:"category,omitempty"`
	Source    string `json:"source,omitempty"`
}

// InsertionSite はデバッグ行の1挿入箇所。
type InsertionSite struct {
	Line int    `json:"line"`
	Text string `json:"text"` // 挿入した行そのもの (UTF-8、インデント込み)
}

// InsertionKindWrap は「対象コードを挟む囲み」であることを表す。行を挟む構造
// なので、全行をまとめて置き換える操作の対象にしてはいけない（#endif が消える）。
// 空の Kind は通常の挿入。この機能より前に作られた記録も空になる。
const InsertionKindWrap = "wrap"

// Insertion はデバッグ行1件。sites が複数なら複数行の塊、または囲みペア。
type Insertion struct {
	ID    string          `json:"id"` // "GN3"
	File  string          `json:"file"`
	Sites []InsertionSite `json:"sites"`
	// Group は撤去の単位となる任意の名前（例: "path-A"）。空は無グループ。
	// 仮説ごとに撒き分けて片方だけ畳む、という使い方のためにある。
	Group string `json:"group,omitempty"`
	Kind  string `json:"kind,omitempty"`
	// Source は誰が入れたか ("" = GUI、"mcp" = AI エージェント)。消し忘れの
	// 最大の原因は「これ誰が入れたんだっけ」なので、撒いた主体を残す。
	// クライアントの申告ではなくサーバ側でリクエストを見て決める。
	Source    string    `json:"source,omitempty"`
	Enabled   bool      `json:"enabled"`
	CreatedAt time.Time `json:"created_at"`
}

// InsertionSourceMCP は MCP ブリッジ経由（AI エージェント）で入った印。
const InsertionSourceMCP = "mcp"

// ProjectFile はプロジェクトファイルのトップレベル構造（複数ツリー対応）。
type ProjectFile struct {
	Version            int               `json:"version"`
	RootDir            string            `json:"root_dir"`
	Description        string            `json:"description,omitempty"` // この .json が何の調査かを表す自由記述
	ActiveTreeID       string            `json:"active_tree_id"`
	Trees              []*Tree           `json:"trees"`
	LineMemos          map[string]string `json:"line_memos,omitempty"`
	LineMemoCategories map[string]string `json:"line_memo_categories,omitempty"`
	LineMemoSources    map[string]string `json:"line_memo_sources,omitempty"`
	// LineMemoTexts はメモを付けた時点の行テキスト。行がずれたことを検出するためだけに使う。
	// 旧データには無いので、値が無いメモは「判定できない」として扱う（勝手に埋めない）。
	LineMemoTexts map[string]string `json:"line_memo_texts,omitempty"`
	RangeMemos    []RangeMemo       `json:"range_memos,omitempty"`
	Bookmarks     map[string]string `json:"bookmarks,omitempty"`
	// Insertions は旧 grepnavi が未知フィールドとして無視できるよう omitempty にする（後方互換）。
	Insertions []Insertion `json:"insertions,omitempty"`
	// OwnWrites は grepnavi 自身がソースを書いた直後の更新時刻 (UnixNano)。鍵はパス。
	// 索引の鮮度判定はソースの更新時刻を見るので、デバッグ行の挿入・撤去まで
	// 「利用者が編集した」と数えてしまう。この時刻のままのファイルは数えない。
	OwnWrites map[string]int64 `json:"own_writes,omitempty"`
	UpdatedAt time.Time        `json:"updated_at"`
}

// TreeMeta はツリー一覧用の軽量メタデータ。
type TreeMeta struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	NodeCount int    `json:"node_count"`
}

// GraphResponse はアクティブツリーの API レスポンス。
type GraphResponse struct {
	ID                 string            `json:"id"`
	Name               string            `json:"name"`
	Nodes              map[string]*Node  `json:"nodes"`
	Edges              []*Edge           `json:"edges"`
	RootDir            string            `json:"root_dir"`
	Description        string            `json:"description,omitempty"`
	FilePath           string            `json:"file_path"`
	// SaveError は非同期の書き込みが最後に失敗したときのメッセージ。書き込みは
	// API 応答の後に走るので、失敗はここで次の応答に載せるしか伝える道が無い。
	SaveError          string            `json:"save_error,omitempty"`
	UpdatedAt          time.Time         `json:"updated_at"`
	Trees              []TreeMeta        `json:"trees"`
	ActiveTreeID       string            `json:"active_tree_id"`
	LineMemos          map[string]string `json:"line_memos,omitempty"`
	LineMemoCategories map[string]string `json:"line_memo_categories,omitempty"`
	LineMemoSources    map[string]string `json:"line_memo_sources,omitempty"`
	// LineMemoTexts はメモを付けた時点の行テキスト。行がずれたことを検出するためだけに使う。
	// 旧データには無いので、値が無いメモは「判定できない」として扱う（勝手に埋めない）。
	LineMemoTexts map[string]string `json:"line_memo_texts,omitempty"`
	RangeMemos    []RangeMemo       `json:"range_memos,omitempty"`
	Bookmarks     map[string]string `json:"bookmarks,omitempty"`
	RootOrder     []string          `json:"root_order,omitempty"`
	Insertions    []Insertion       `json:"insertions,omitempty"`
}

func NewProjectFile(rootDir string) *ProjectFile {
	t := NewTree("ツリー1")
	return &ProjectFile{
		Version:      2,
		RootDir:      rootDir,
		ActiveTreeID: t.ID,
		Trees:        []*Tree{t},
	}
}

func NewTree(name string) *Tree {
	now := time.Now()
	return &Tree{
		ID:        GenID(),
		Name:      name,
		Nodes:     make(map[string]*Node),
		Edges:     []*Edge{},
		CreatedAt: now,
		UpdatedAt: now,
	}
}

func GenID() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
