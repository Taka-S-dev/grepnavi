package graph

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const maxUndoDepth = 50

// undoSnapshot はツリーの構造スナップショット（アンドゥ用）。
type undoSnapshot struct {
	treeID    string
	nodes     map[string]*Node
	edges     []*Edge
	rootOrder []string
}

// saveJob は1回分のディスク書き込み（保存先 + 内容）。保存先 path を save() 呼び出し時の
// filePath に固定して内容と束ねることで、書き込みが遅延する間に filePath が変わっても
// （新規 / 別ファイルを開く等）、内容が誤ったファイルへ書かれるのを防ぐ。
type saveJob struct {
	path string
	data []byte
}

// Store はプロジェクトファイルのインメモリストアと JSON 永続化を担う。
type Store struct {
	mu        sync.RWMutex
	pf        *ProjectFile
	filePath  string
	saveCh    chan saveJob   // バックグラウンド書き込みキュー（最新1件のみ保持）
	saveDone  chan struct{}  // saveLoop 終了の合図
	closed    bool           // Close 済み。以降 saveCh へ送らない
	undoStack []undoSnapshot // アンドゥ履歴（メモリのみ、永続化しない）
	// saveErr は saveLoop が最後に踏んだ書き込み失敗。save() はキューに入れた時点で
	// 成功を返すので、ここに残さないと呼び出し側には永久に届かない。
	// saveLoop が書き、応答を組み立てる側が読む。s.mu の外で動くので別に守る。
	saveErr atomic.Value // string
}

// Close は保存キューを閉じ、書き込み中のジョブが終わるまで待つ。
// 書き込みは非同期なので、待たずに保存先ディレクトリを消すと
// （テストの t.TempDir の後始末など）削除と書き込みが競合する。
func (s *Store) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	s.mu.Unlock()
	close(s.saveCh)
	<-s.saveDone
}

func NewStore(filePath, rootDir string) *Store {
	return newStore(filePath, rootDir, false)
}

// NewWorkingStore は作業ファイル用のストアを作る。
//
// 前回の内容をそのまま読み込むと「名前を付けて保存したものを開いている」ように
// 見えてしまう。名前を付けなければ一時的、というルールを一本にするため、
// 起動時は必ず空から始め、前回の内容は復元ファイルへ退避しておく。
// （-graph を明示したときは利用者が名前を付けたのと同じなので NewStore を使う）
func NewWorkingStore(filePath, rootDir string) *Store {
	return newStore(filePath, rootDir, true)
}

func newStore(filePath, rootDir string, fresh bool) *Store {
	s := &Store{
		filePath: filePath,
		saveCh:   make(chan saveJob, 1),
		saveDone: make(chan struct{}),
	}
	if fresh {
		rotateToRecover(filePath)
		s.pf = NewProjectFile(rootDir)
	} else if pf, err := loadProjectFile(filePath); err == nil {
		s.pf = pf
	} else {
		s.pf = NewProjectFile(rootDir)
	}
	go s.saveLoop()
	return s
}

// RecoverPath は作業ファイルの退避先。graph.json → graph.recover.json
func RecoverPath(filePath string) string {
	if filePath == "" {
		return ""
	}
	return strings.TrimSuffix(filePath, ".json") + ".recover.json"
}

// rotateToRecover は中身のある作業ファイルを復元ファイルへリネームする。
// 空（ノード0件）なら復元する価値がないので、古い復元ファイルを残したまま消す。
func rotateToRecover(filePath string) {
	if filePath == "" {
		return
	}
	pf, err := loadProjectFile(filePath)
	if err != nil {
		return // 無い / 壊れている → 退避するものが無い
	}
	if countNodes(pf) == 0 {
		_ = os.Remove(filePath)
		return
	}
	rp := RecoverPath(filePath)
	_ = os.Remove(rp) // Rename は既存ファイルがあると Windows で失敗する
	if err := os.Rename(filePath, rp); err != nil {
		slog.Warn("failed to rotate working graph", "path", filePath, "err", err)
	}
}

func countNodes(pf *ProjectFile) int {
	n := 0
	for _, t := range pf.Trees {
		if t != nil {
			n += len(t.Nodes)
		}
	}
	return n
}

// RecoverInfo は復元ファイルの有無と規模。無ければ nil。
type RecoverInfo struct {
	Path  string `json:"path"`
	Nodes int    `json:"nodes"`
}

// Recover は今の作業ファイルに対応する復元ファイルの情報を返す。
func (s *Store) Recover() *RecoverInfo {
	s.mu.RLock()
	rp := RecoverPath(s.filePath)
	s.mu.RUnlock()
	if rp == "" {
		return nil
	}
	pf, err := loadProjectFile(rp)
	if err != nil {
		return nil
	}
	n := countNodes(pf)
	if n == 0 {
		return nil
	}
	return &RecoverInfo{Path: rp, Nodes: n}
}

// RestoreRecover は復元ファイルの内容を読み込む。保存先は作業ファイルのまま変えない
// （復元しても「名前を付けていない」状態は維持する）。
func (s *Store) RestoreRecover() (*GraphResponse, error) {
	rp := RecoverPath(s.filePath)
	pf, err := loadProjectFile(rp)
	if err != nil {
		return nil, fmt.Errorf("復元できるデータがありません: %w", err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf = pf
	s.undoStack = nil
	if err := s.save(); err != nil {
		return nil, err
	}
	return s.buildResponse(s.activeTree()), nil
}

// saveLoop はバックグラウンドでディスク書き込みを処理する。
// ミューテックスを保持せずに I/O を行うことで、書き込み競合によるロック詰まりを防ぐ。
func (s *Store) saveLoop() {
	defer close(s.saveDone)
	for job := range s.saveCh {
		if job.path == "" {
			continue // 保存先未確定（新規 / 未保存グラフ）は書き込まない
		}
		tmp := job.path + ".tmp"
		err := os.WriteFile(tmp, job.data, 0644)
		if err == nil {
			err = os.Rename(tmp, job.path)
		}
		if err != nil {
			slog.Error("failed to write project file", "path", job.path, "err", err)
			s.saveErr.Store(err.Error())
			continue
		}
		s.saveErr.Store("")
	}
}

// OwnWriteKey は OwnWrites の鍵。区切りと大小を揃え、同じファイルが別表記で
// 二重に載らないようにする。
func OwnWriteKey(path string) string {
	return strings.ToLower(filepath.ToSlash(filepath.Clean(path)))
}

// RecordOwnWrite は grepnavi 自身がソースを書いた直後の更新時刻を覚える。
func (s *Store) RecordOwnWrite(path string, mtime time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pf.OwnWrites == nil {
		s.pf.OwnWrites = map[string]int64{}
	}
	s.pf.OwnWrites[OwnWriteKey(path)] = mtime.UnixNano()
	_ = s.save()
}

// IsOwnWrite は path の現在の更新時刻が、grepnavi 自身の最後の書き込みのままかを返す。
// 利用者がその後に編集していれば時刻が変わるので false になる。
func (s *Store) IsOwnWrite(path string, mtime time.Time) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	ns, ok := s.pf.OwnWrites[OwnWriteKey(path)]
	return ok && ns == mtime.UnixNano()
}

// LastSaveError は非同期の書き込みが最後に失敗したときのメッセージ。
// 直近の書き込みが成功していれば空。
func (s *Store) LastSaveError() string {
	v, _ := s.saveErr.Load().(string)
	return v
}

func loadProjectFile(path string) (*ProjectFile, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var pf ProjectFile
	if err := json.Unmarshal(data, &pf); err != nil {
		return nil, err
	}
	if len(pf.Trees) == 0 {
		return nil, fmt.Errorf("no trees in project file")
	}
	for _, t := range pf.Trees {
		if t == nil {
			return nil, fmt.Errorf("project file contains nil tree element")
		}
		if t.Nodes == nil {
			t.Nodes = make(map[string]*Node)
		}
		if t.Edges == nil {
			t.Edges = []*Edge{}
		}
	}
	return &pf, nil
}

// save はインメモリ状態を JSON にシリアライズして saveCh に送る。
// ミューテックス保持中に呼ぶこと（s.pf への安全なアクセスのため）。
// 実際のディスク書き込みは saveLoop で行われるため、この関数はブロックしない。
// 連続して呼ばれた場合は最新の1件のみが書き込まれる（中間状態は破棄）。
func (s *Store) save() error {
	if s.closed {
		return nil
	}
	s.pf.UpdatedAt = time.Now()
	data, err := json.MarshalIndent(s.pf, "", "  ")
	if err != nil {
		return err
	}
	// 保存先を呼び出し時の filePath に固定して内容と束ねる。
	job := saveJob{path: s.filePath, data: data}
	// 古い pending を捨てて最新を送る（ノンブロッキング）。
	// 捨てる側の受信も非ブロッキングであること。「満杯」を見てから受信するまでの
	// 隙間に saveLoop が取り出していると、チャネルは空で受信者だけが2人になり、
	// 送信者の居ないチャネルを互いに待つデッドロックになる（CI で実際に発生）。
	select {
	case s.saveCh <- job:
	default:
		select {
		case <-s.saveCh:
		default:
		}
		// この時点でバッファは空（取り出したのが自分でも saveLoop でも）。
		// 送信者は mutex 下の自分だけなので、容量1への送信はブロックしない。
		s.saveCh <- job
	}
	return nil
}

// activeTree は現在アクティブなツリーを返す（ロック保持中に呼ぶこと）。
func (s *Store) activeTree() *Tree {
	for _, t := range s.pf.Trees {
		if t.ID == s.pf.ActiveTreeID {
			return t
		}
	}
	if len(s.pf.Trees) > 0 {
		s.pf.ActiveTreeID = s.pf.Trees[0].ID
		return s.pf.Trees[0]
	}
	t := NewTree("ツリー1")
	s.pf.Trees = []*Tree{t}
	s.pf.ActiveTreeID = t.ID
	return t
}

func (s *Store) treeMetas() []TreeMeta {
	metas := make([]TreeMeta, 0, len(s.pf.Trees))
	for _, t := range s.pf.Trees {
		if t != nil {
			metas = append(metas, TreeMeta{ID: t.ID, Name: t.Name, NodeCount: len(t.Nodes)})
		}
	}
	return metas
}

func (s *Store) buildResponse(t *Tree) *GraphResponse {
	return &GraphResponse{
		ID:                 t.ID,
		Name:               t.Name,
		Nodes:              t.Nodes,
		Edges:              t.Edges,
		RootDir:            s.pf.RootDir,
		Description:        s.pf.Description,
		FilePath:           s.filePath,
		SaveError:          s.LastSaveError(),
		UpdatedAt:          t.UpdatedAt,
		Trees:              s.treeMetas(),
		ActiveTreeID:       s.pf.ActiveTreeID,
		LineMemos:          s.pf.LineMemos,
		LineMemoCategories: s.pf.LineMemoCategories,
		LineMemoSources:    s.pf.LineMemoSources,
		LineMemoTexts:      s.pf.LineMemoTexts,
		RangeMemos:         s.pf.RangeMemos,
		Bookmarks:          s.pf.Bookmarks,
		RootOrder:          t.RootOrder,
		Insertions:         s.pf.Insertions,
	}
}

// ===== アンドゥ =====

// pushUndo はアクティブツリーの現在状態をスナップショットとして保存する。
// ミューテックスを保持中に呼ぶこと（内部用）。
func (s *Store) pushUndo(t *Tree) {
	// JSON 経由でディープコピー
	data, err := json.Marshal(struct {
		Nodes     map[string]*Node `json:"nodes"`
		Edges     []*Edge          `json:"edges"`
		RootOrder []string         `json:"root_order"`
	}{t.Nodes, t.Edges, t.RootOrder})
	if err != nil {
		return
	}
	var snap struct {
		Nodes     map[string]*Node `json:"nodes"`
		Edges     []*Edge          `json:"edges"`
		RootOrder []string         `json:"root_order"`
	}
	if err := json.Unmarshal(data, &snap); err != nil {
		return
	}
	s.undoStack = append(s.undoStack, undoSnapshot{
		treeID:    t.ID,
		nodes:     snap.Nodes,
		edges:     snap.Edges,
		rootOrder: snap.RootOrder,
	})
	if len(s.undoStack) > maxUndoDepth {
		s.undoStack = s.undoStack[1:]
	}
}

// PushUndo はロックを取得してアクティブツリーのスナップショットを保存する（外部向け）。
func (s *Store) PushUndo() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pushUndo(s.activeTree())
}

// Undo は最後のスナップショットに戻す。
func (s *Store) Undo() (*GraphResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// アクティブツリーのエントリを末尾から探す
	t := s.activeTree()
	idx := -1
	for i := len(s.undoStack) - 1; i >= 0; i-- {
		if s.undoStack[i].treeID == t.ID {
			idx = i
			break
		}
	}
	if idx < 0 {
		return nil, fmt.Errorf("これ以上戻れません")
	}
	snap := s.undoStack[idx]
	s.undoStack = append(s.undoStack[:idx], s.undoStack[idx+1:]...)
	t.Nodes = snap.nodes
	t.Edges = snap.edges
	t.RootOrder = snap.rootOrder
	t.UpdatedAt = time.Now()
	if err := s.save(); err != nil {
		return nil, err
	}
	return s.buildResponse(t), nil
}

func (s *Store) ReorderRoot(order []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.activeTree()
	s.pushUndo(t)
	t.RootOrder = order
	t.UpdatedAt = time.Now()
	return s.save()
}

// GetGraphResponse はアクティブツリーの GraphResponse を返す。
// GetTreeResponse は name のツリーをアクティブを変えずに返す。MCP が active でない
// タブの中身を見るため（重複追加の確認や parent_id の選定）。
func (s *Store) GetTreeResponse(name string) (*GraphResponse, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t := s.treeByName(name)
	if t == nil {
		return nil, false
	}
	return s.buildResponse(t), true
}

func (s *Store) GetGraphResponse() *GraphResponse {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.buildResponse(s.activeTree())
}

// ===== 調査ダイジェスト =====

const (
	_digestMaxRoots   = 10  // 起点ノードの表示上限
	_digestMaxMemoLen = 120 // メモの切り詰め長
)

// DigestNode は Digest に載せる起点ノード1件。
type DigestNode struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	File     string `json:"file,omitempty"`
	Line     int    `json:"line,omitempty"`
	Memo     string `json:"memo,omitempty"`
	Children int    `json:"children,omitempty"`
}

// Digest は調査の要約。セッションをまたいで再開するときに
// 「何を調べていて、どこまで確認済みか」を1回の応答で分かるようにするためのもの。
// 全ノードを返すグラフ取得とは別物で、上限を付けた固定サイズに保つ。
type Digest struct {
	Tree        string `json:"tree"`
	Description string `json:"description,omitempty"`
	Trees       int    `json:"trees"`
	Nodes       int    `json:"nodes"`
	Unverified  int    `json:"unverified"` // 未確認タグ付きメモの数
	LineMemos   int    `json:"line_memos"`
	RangeMemos  int    `json:"range_memos"`
	// OutsideRoot は現在の root の外を指すノード数。グラフは root を切り替えても
	// 残るので、別プロジェクトのノードが混ざりうる。0 のときは出さない。
	OutsideRoot int          `json:"outside_root,omitempty"`
	Roots       []DigestNode `json:"roots,omitempty"`
	// RootsTotal は Roots を打ち切ったときだけ入る起点の総数。
	// 値があること自体が「これで全部ではない」の合図になる。
	RootsTotal int `json:"roots_total,omitempty"`
	// Tabs はタブが 2 つ以上あるときだけ入る。別の話題のタブへ足すか、いまの
	// タブに足すかを、全ノードを取らずに決められるようにする。
	Tabs []TabDigest `json:"tabs,omitempty"`
}

// TabDigest はタブ 1 つの要約。
type TabDigest struct {
	Name   string `json:"name"`
	Nodes  int    `json:"nodes"`
	Active bool   `json:"active,omitempty"`
}

// 未確認を表すタグ。client 側で自動付与されるものと同じ集合。
var _unverifiedTags = []string{"[未確認]", "[未読]", "[推測]", "[unverified]", "[inferred]"}

func isUnverifiedMemo(memo string) bool {
	t := strings.TrimSpace(memo)
	for _, tag := range _unverifiedTags {
		if len(t) >= len(tag) && strings.EqualFold(t[:len(tag)], tag) {
			return true
		}
	}
	return false
}

func truncateMemo(memo string) string {
	m := strings.TrimSpace(memo)
	r := []rune(m)
	if len(r) <= _digestMaxMemoLen {
		return m
	}
	return string(r[:_digestMaxMemoLen]) + "…"
}

// isOutsideRoot は file が root 配下でないかを返す。
// 大文字小文字と区切り文字を吸収する（Windows のパスは両方揺れる）。
func isOutsideRoot(file, root string) bool {
	if file == "" || root == "" {
		return false
	}
	norm := func(p string) string {
		return strings.ToLower(strings.TrimRight(strings.ReplaceAll(p, "\\", "/"), "/"))
	}
	return !strings.HasPrefix(norm(file)+"/", norm(root)+"/")
}

// GetDigest はアクティブツリーの要約を返す。
// root には現在の検索ルートを渡す。ProjectFile.RootDir とは限らない
// （root を切り替えてもグラフは残るため、両者はずれうる）。
func (s *Store) GetDigest(root string) Digest {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t := s.activeTree()
	d := Digest{
		Tree:        t.Name,
		Description: s.pf.Description,
		Trees:       len(s.pf.Trees),
		Nodes:       len(t.Nodes),
		LineMemos:   len(s.pf.LineMemos),
		RangeMemos:  len(s.pf.RangeMemos),
	}
	for _, n := range t.Nodes {
		if isUnverifiedMemo(n.Memo) {
			d.Unverified++
		}
		if isOutsideRoot(n.Match.File, root) {
			d.OutsideRoot++
		}
	}
	if len(s.pf.Trees) > 1 {
		for _, tr := range s.pf.Trees {
			d.Tabs = append(d.Tabs, TabDigest{Name: tr.Name, Nodes: len(tr.Nodes), Active: tr.ID == t.ID})
		}
	}
	// 起点は RootOrder の順（map の反復順はランダムなので、これがないと
	// 同じグラフでも呼ぶたび並びが変わる）。RootOrder が空のこともあるので、その場合は親を持たないノードから組み立てる。
	order := t.RootOrder
	if len(order) == 0 {
		child := map[string]bool{}
		for _, n := range t.Nodes {
			for _, c := range n.Children {
				child[c] = true
			}
		}
		for id := range t.Nodes {
			if !child[id] {
				order = append(order, id)
			}
		}
		sort.Strings(order)
	}
	for _, id := range order {
		if len(d.Roots) >= _digestMaxRoots {
			d.RootsTotal = len(order)
			break
		}
		n := t.Nodes[id]
		if n == nil {
			continue
		}
		d.Roots = append(d.Roots, DigestNode{
			ID:       n.ID,
			Label:    n.Label,
			File:     n.Match.File,
			Line:     n.Match.Line,
			Memo:     truncateMemo(n.Memo),
			Children: len(n.Children),
		})
	}
	return d
}

func (s *Store) SetRootDir(root string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf.RootDir = root
	_ = s.save()
}

func (s *Store) SetRootDirNoSave(root string) {
	s.mu.Lock()
	s.pf.RootDir = root
	s.mu.Unlock()
}

// SetDescription はこの .json の調査メモ（自由記述）を設定して保存する。
func (s *Store) SetDescription(desc string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf.Description = desc
	return s.save()
}

func (s *Store) GetFilePath() string {
	return s.filePath
}

func (s *Store) GetRootDir() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.pf.RootDir
}

// ===== ツリー管理 =====

func (s *Store) CreateTree(name string) (*GraphResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := NewTree(name)
	s.pf.Trees = append(s.pf.Trees, t)
	s.pf.ActiveTreeID = t.ID
	return s.buildResponse(t), s.save()
}

func (s *Store) SwitchTree(id string) (*GraphResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.pf.Trees {
		if t.ID == id {
			s.pf.ActiveTreeID = id
			if err := s.save(); err != nil {
				return nil, err
			}
			return s.buildResponse(t), nil
		}
	}
	return nil, fmt.Errorf("tree %s not found", id)
}

// EnsureTree は name のツリーを返し、無ければ作る。アクティブは変えない。
// MCP が「いまの話題と違う」ノードを別のタブへ入れるときの入口で、人が見ている
// タブを AI の都合で切り替えないために、作成と切り替えを分けている。
func (s *Store) EnsureTree(name string) (meta TreeMeta, created bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if t := s.treeByName(name); t != nil {
		return TreeMeta{ID: t.ID, Name: t.Name, NodeCount: len(t.Nodes)}, false, nil
	}
	t := NewTree(name)
	s.pf.Trees = append(s.pf.Trees, t)
	return TreeMeta{ID: t.ID, Name: t.Name}, true, s.save()
}

// treeByName は名前が一致するツリー。大文字小文字だけ違う名前は同じタブとみなす
// （AI が "TLS handshake" と "tls handshake" を別のタブに割らないように）。
func (s *Store) treeByName(name string) *Tree {
	for _, t := range s.pf.Trees {
		if t.Name == name {
			return t
		}
	}
	for _, t := range s.pf.Trees {
		if strings.EqualFold(t.Name, name) {
			return t
		}
	}
	return nil
}

func (s *Store) treeByID(id string) *Tree {
	if id == "" {
		return s.activeTree()
	}
	for _, t := range s.pf.Trees {
		if t.ID == id {
			return t
		}
	}
	return nil
}

// treeOfNode は id のノードを持つツリー。アクティブを先に見る: 同じ検索結果を
// 2 つのタブにピンすると同じ ID が両方にあり、人が触っているのは見えている方。
// MCP は active でないタブにもノードを置くので、active だけ見ると「追加は
// できたのにメモが付かない」になる。
func (s *Store) treeOfNode(id string) *Tree {
	t := s.activeTree()
	if _, ok := t.Nodes[id]; ok {
		return t
	}
	for _, o := range s.pf.Trees {
		if _, ok := o.Nodes[id]; ok {
			return o
		}
	}
	return nil
}

func (s *Store) RenameTree(id, name string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, t := range s.pf.Trees {
		if t.ID == id {
			t.Name = name
			return s.save()
		}
	}
	return fmt.Errorf("tree %s not found", id)
}

// MoveNodeToTree は active tree から node とその子孫を target tree に丸ごと移す。
// subtree 内部の edge は持っていき、外向き edge は破棄する。target tree では
// root order の末尾に追加する。cross-tree undo は構造的に整合が取りにくいため
// 対応しない (戻したい場合は target 側から再 drag する想定)。
func (s *Store) MoveNodeToTree(nodeID, targetTreeID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	src := s.activeTree()
	if src.ID == targetTreeID {
		return fmt.Errorf("移動元と同じツリーです")
	}
	if _, ok := src.Nodes[nodeID]; !ok {
		return fmt.Errorf("node %s not found", nodeID)
	}
	var dst *Tree
	for _, t := range s.pf.Trees {
		if t.ID == targetTreeID {
			dst = t
			break
		}
	}
	if dst == nil {
		return fmt.Errorf("tree %s not found", targetTreeID)
	}

	subtreeIDs := map[string]bool{}
	var walk func(id string)
	walk = func(id string) {
		if subtreeIDs[id] {
			return
		}
		n, ok := src.Nodes[id]
		if !ok {
			return
		}
		subtreeIDs[id] = true
		for _, c := range n.Children {
			walk(c)
		}
	}
	walk(nodeID)

	for id := range subtreeIDs {
		dst.Nodes[id] = src.Nodes[id]
		delete(src.Nodes, id)
	}
	srcEdges := src.Edges[:0]
	for _, e := range src.Edges {
		fromIn, toIn := subtreeIDs[e.From], subtreeIDs[e.To]
		switch {
		case fromIn && toIn:
			dst.Edges = append(dst.Edges, e)
		case !fromIn && !toIn:
			srcEdges = append(srcEdges, e)
		}
	}
	src.Edges = srcEdges
	// 残った src node の Children と RootOrder から moved ID を全て掃き出す。
	// DAG (複数親 / root と child 兼任) で dangling ref を残さないため。
	for _, n := range src.Nodes {
		for movedID := range subtreeIDs {
			n.Children = removeStr(n.Children, movedID)
		}
	}
	for movedID := range subtreeIDs {
		src.RootOrder = removeStr(src.RootOrder, movedID)
	}
	if !containsStr(dst.RootOrder, nodeID) {
		dst.RootOrder = append(dst.RootOrder, nodeID)
	}
	now := time.Now()
	src.UpdatedAt = now
	dst.UpdatedAt = now
	return s.save()
}

func (s *Store) DeleteTree(id string) (*GraphResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.pf.Trees) <= 1 {
		return nil, fmt.Errorf("最後のツリーは削除できません")
	}
	idx := -1
	for i, t := range s.pf.Trees {
		if t.ID == id {
			idx = i
			break
		}
	}
	if idx == -1 {
		return nil, fmt.Errorf("tree %s not found", id)
	}
	s.pf.Trees = append(s.pf.Trees[:idx], s.pf.Trees[idx+1:]...)
	if s.pf.ActiveTreeID == id {
		s.pf.ActiveTreeID = s.pf.Trees[0].ID
	}
	t := s.activeTree()
	return s.buildResponse(t), s.save()
}

func (s *Store) ClearActiveTree() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.activeTree()
	t.Nodes = make(map[string]*Node)
	t.Edges = []*Edge{}
	t.UpdatedAt = time.Now()
	return s.save()
}

// ResetInMemory はグラフをメモリ上でのみリセットし、ファイルへの保存は行わない。
// ルート切り替え時など、既存ファイルを壊さずに状態をクリアしたい場合に使う。
func (s *Store) ResetInMemory(rootDir string) *GraphResponse {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf = NewProjectFile(rootDir)
	s.filePath = ""
	return s.buildResponse(s.activeTree())
}

// ===== ノード操作 =====

func (s *Store) AddNode(n *Node) (*Node, error) {
	return s.AddNodeIn("", n)
}

// AddNodeIn は treeID のツリーへ足す（"" はアクティブ）。
func (s *Store) AddNodeIn(treeID string, n *Node) (*Node, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.treeByID(treeID)
	if t == nil {
		return nil, fmt.Errorf("tree %s not found", treeID)
	}
	if existing, ok := t.Nodes[n.ID]; ok {
		return existing, nil
	}
	if n.Tags == nil {
		n.Tags = []string{}
	}
	if n.Children == nil {
		n.Children = []string{}
	}
	if n.Label == "" {
		n.Label = fmt.Sprintf("%s:%d", shortPath(n.Match.File), n.Match.Line)
	}
	t.Nodes[n.ID] = n
	t.UpdatedAt = time.Now()
	return n, s.save()
}

func (s *Store) UpdateNode(id string, fn func(*Node)) (*Node, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.treeOfNode(id)
	if t == nil {
		return nil, fmt.Errorf("node %s not found", id)
	}
	n := t.Nodes[id]
	fn(n)
	t.UpdatedAt = time.Now()
	return n, s.save()
}

// ClearAllDefs は全 tree の全 node から Def (auto resolve cache) を消す。
// DefOverride (user 手動) は保持する。変更が無ければ save をスキップする。
func (s *Store) ClearAllDefs() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for _, t := range s.pf.Trees {
		treeChanged := false
		for _, n := range t.Nodes {
			if n.Def != nil {
				n.Def = nil
				treeChanged = true
			}
		}
		if treeChanged {
			t.UpdatedAt = time.Now()
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return s.save()
}

func (s *Store) DeleteNode(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.treeOfNode(id)
	if t == nil {
		return fmt.Errorf("node %s not found", id)
	}
	// ノード削除を Ctrl+Z / /api/graph/undo で巻き戻せるようにする。
	// Reparent / ReorderRoot と同じパターン。
	s.pushUndo(t)
	delete(t.Nodes, id)
	for _, n := range t.Nodes {
		n.Children = removeStr(n.Children, id)
	}
	edges := t.Edges[:0]
	for _, e := range t.Edges {
		if e.From != id && e.To != id {
			edges = append(edges, e)
		}
	}
	t.Edges = edges
	t.UpdatedAt = time.Now()
	return s.save()
}

// ===== エッジ操作 =====

func (s *Store) AddEdge(e *Edge) (*Edge, error) {
	return s.AddEdgeIn("", e)
}

// ErrParentNotFound は親に指定したノードがそのツリーに無いとき。別のタブの
// ノードを親にしようとした MCP の呼び出しがここに来る。
var ErrParentNotFound = errors.New("parent node not found in tree")

// AddEdgeIn は treeID のツリーに辺を足す（"" はアクティブ）。親が無い辺は
// 足さない: 親が別のタブにあると、見えないところにぶら下がりだけが残る。
func (s *Store) AddEdgeIn(treeID string, e *Edge) (*Edge, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.treeByID(treeID)
	if t == nil {
		return nil, fmt.Errorf("tree %s not found", treeID)
	}
	if _, ok := t.Nodes[e.From]; !ok {
		return nil, fmt.Errorf("%w: %s", ErrParentNotFound, e.From)
	}
	for _, existing := range t.Edges {
		if existing.From == e.From && existing.To == e.To && existing.Label == e.Label {
			return existing, nil
		}
	}
	t.Edges = append(t.Edges, e)
	if parent, ok := t.Nodes[e.From]; ok {
		if !containsStr(parent.Children, e.To) {
			parent.Children = append(parent.Children, e.To)
		}
	}
	t.UpdatedAt = time.Now()
	return e, s.save()
}

func (s *Store) DeleteEdge(from, to string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.activeTree()
	edges := t.Edges[:0]
	found := false
	for _, e := range t.Edges {
		if e.From == from && e.To == to {
			found = true
			continue
		}
		edges = append(edges, e)
	}
	if !found {
		return fmt.Errorf("edge %s->%s not found", from, to)
	}
	t.Edges = edges
	if parent, ok := t.Nodes[from]; ok {
		parent.Children = removeStr(parent.Children, to)
	}
	t.UpdatedAt = time.Now()
	return s.save()
}

// ===== ツリー再構成 =====

func (s *Store) Reparent(nodeID, newParentID, edgeLabel string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.treeOfNode(nodeID)
	if t == nil {
		return fmt.Errorf("node %s not found", nodeID)
	}
	s.pushUndo(t)
	if newParentID != "" {
		if _, ok := t.Nodes[newParentID]; !ok {
			return fmt.Errorf("parent %s not found", newParentID)
		}
		if isDescendantInTree(t, newParentID, nodeID) {
			return fmt.Errorf("循環参照になります")
		}
	}
	for _, n := range t.Nodes {
		n.Children = removeStr(n.Children, nodeID)
	}
	edges := t.Edges[:0]
	for _, e := range t.Edges {
		if e.To != nodeID {
			edges = append(edges, e)
		}
	}
	t.Edges = edges
	if newParentID != "" {
		// 子になるノードはルート順から除去する
		t.RootOrder = removeStr(t.RootOrder, nodeID)
		parent := t.Nodes[newParentID]
		if !containsStr(parent.Children, nodeID) {
			parent.Children = append(parent.Children, nodeID)
		}
		if edgeLabel == "" {
			edgeLabel = "ref"
		}
		t.Edges = append(t.Edges, &Edge{
			ID:    fmt.Sprintf("%s->%s", head(newParentID, 8), head(nodeID, 8)),
			From:  newParentID,
			To:    nodeID,
			Label: edgeLabel,
		})
	}
	t.UpdatedAt = time.Now()
	return s.save()
}

func isDescendantInTree(t *Tree, target, root string) bool {
	visited := make(map[string]bool)
	return isDescendantRec(t, target, root, visited)
}

func isDescendantRec(t *Tree, target, root string, visited map[string]bool) bool {
	if visited[root] {
		return false
	}
	visited[root] = true
	n, ok := t.Nodes[root]
	if !ok {
		return false
	}
	for _, c := range n.Children {
		if c == target {
			return true
		}
		if isDescendantRec(t, target, c, visited) {
			return true
		}
	}
	return false
}

// ===== プロジェクトファイル保存/読み込み =====

// MemoSnapshot は line / range memo の状態をまとめたもの。
// UpdateMemos / SaveAs / ExportJSON で受け渡す。
type MemoSnapshot struct {
	LineMemos          map[string]string
	LineMemoCategories map[string]string
	LineMemoSources    map[string]string
	LineMemoTexts      map[string]string
	RangeMemos         []RangeMemo
	Bookmarks          map[string]string
}

func (s *Store) UpdateMemos(m MemoSnapshot) error {
	// save() は s.pf を JSON にするので、ロックを手放す前に呼ぶ。
	// 外して呼ぶと、同時に走るノード追加と map を巡って競合する（-race で再現）。
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf.LineMemos = m.LineMemos
	s.pf.LineMemoCategories = m.LineMemoCategories
	s.pf.LineMemoSources = m.LineMemoSources
	s.pf.LineMemoTexts = m.LineMemoTexts
	s.pf.RangeMemos = m.RangeMemos
	s.pf.Bookmarks = m.Bookmarks
	return s.save()
}

func (s *Store) SaveAs(path string, m MemoSnapshot) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pf.LineMemos = m.LineMemos
	s.pf.LineMemoCategories = m.LineMemoCategories
	s.pf.LineMemoSources = m.LineMemoSources
	s.pf.LineMemoTexts = m.LineMemoTexts
	s.pf.RangeMemos = m.RangeMemos
	s.pf.Bookmarks = m.Bookmarks
	s.pf.UpdatedAt = time.Now()
	data, err := json.MarshalIndent(s.pf, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	s.filePath = path
	return nil
}

func (s *Store) OpenFile(path string) (*GraphResponse, error) {
	pf, err := loadProjectFile(path)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.pf = pf
	s.filePath = path
	resp := s.buildResponse(s.activeTree())
	s.mu.Unlock()
	return resp, nil
}

// ExportJSON は現在のプロジェクトを JSON バイト列として返す（ファイル書き込みなし）。
func (s *Store) ExportJSON(m MemoSnapshot) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	pf := *s.pf
	pf.LineMemos = m.LineMemos
	pf.LineMemoCategories = m.LineMemoCategories
	pf.LineMemoSources = m.LineMemoSources
	pf.RangeMemos = m.RangeMemos
	pf.Bookmarks = m.Bookmarks
	pf.UpdatedAt = time.Now()
	return json.MarshalIndent(&pf, "", "  ")
}

// ImportJSON は JSON バイト列をパースしてプロジェクトとしてロードする（ファイル読み込みなし）。
func (s *Store) ImportJSON(data []byte) (*GraphResponse, error) {
	var pf ProjectFile
	if err := json.Unmarshal(data, &pf); err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.pf = &pf
	resp := s.buildResponse(s.activeTree())
	s.mu.Unlock()
	return resp, nil
}

// ===== ユーティリティ =====

func shortPath(p string) string {
	if len(p) > 40 {
		return "..." + p[len(p)-37:]
	}
	return p
}

func removeStr(ss []string, s string) []string {
	out := ss[:0]
	for _, v := range ss {
		if v != s {
			out = append(out, v)
		}
	}
	return out
}

func containsStr(ss []string, s string) bool {
	for _, v := range ss {
		if v == s {
			return true
		}
	}
	return false
}
