package api

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"grepnavi/proc"
	"grepnavi/search"
)

// 大規模 project で rg --files が秒単位かかるため (root, glob) 単位でメモ化する。
// 無効化は root 変更時の invalidateFilesCache で行う。
var filesCache struct {
	sync.RWMutex
	root    string
	entries map[string][]string // glob → files
}

// dirsCache は /api/dirs の結果キャッシュ。大きいリポジトリでは walk 自体が
// 数秒かかる（EDR 環境ではメタデータアクセスも検査対象）ため root 単位で保持し、
// filesCache と同じタイミング（root 変更等）で破棄する。
var dirsCache struct {
	sync.Mutex
	root string
	dirs []string
}

func invalidateFilesCache() {
	filesCache.Lock()
	filesCache.root = ""
	filesCache.entries = nil
	filesCache.Unlock()
	dirsCache.Lock()
	dirsCache.root = ""
	dirsCache.dirs = nil
	dirsCache.Unlock()
}

func setFilesCache(root, glob string, files []string) {
	filesCache.Lock()
	if filesCache.root != root || filesCache.entries == nil {
		filesCache.root = root
		filesCache.entries = map[string][]string{}
	}
	filesCache.entries[glob] = files
	filesCache.Unlock()
}

// --- /api/open ---

// handleOpen は外部エディタを起動する。任意のコマンドを実行できる要求なので、
// GET では受け付けない。GET は <img src> / <script src> / リンク遷移など
// マークアップだけで発火でき、CSRF の中で最も踏ませやすい経路になる。
// POST なら攻撃者はスクリプトを実行できる状況が必要になる。
func (h *Handler) handleOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "POST only", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	file := q.Get("file")
	line := q.Get("line")
	editor := q.Get("editor")
	if file == "" {
		jsonErr(w, "file is required", http.StatusBadRequest)
		return
	}
	if err := openInEditor(file, line, editor); err != nil {
		jsonErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"status": "ok"})
}

// --- /api/reveal ---

func (h *Handler) handleReveal(w http.ResponseWriter, r *http.Request) {
	file := r.URL.Query().Get("file")
	if file == "" {
		jsonErr(w, "file is required", http.StatusBadRequest)
		return
	}
	if err := revealInExplorer(file); err != nil {
		jsonErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{"status": "ok"})
}

// --- /api/grepnavi ---

const grepnaviFile = ".grepnavi"

func addGraphToGrepnavi(root, graphPath string) {
	if root == "" || graphPath == "" {
		return
	}
	p := filepath.Join(root, grepnaviFile)
	cfg := readGrepnavi(p)
	cfg.Root = root
	clean := filepath.Clean(graphPath)
	for _, g := range cfg.Graphs {
		if filepath.Clean(g) == clean {
			return
		}
	}
	cfg.Graphs = append(cfg.Graphs, graphPath)
	_ = writeGrepnavi(p, cfg)
}

type grepnaviCfg struct {
	Root   string   `json:"root"`
	Graphs []string `json:"graphs"`
	// Exclude はこのプロジェクトの対象から外すパス（.gitignore と同じ書き方）。
	// 検索の絞り込みではなく「何を読むツリーとみなすか」の宣言で、検索・参照・
	// 定義ジャンプ・MCP のすべてに効く。既定は空（推測で外さない）。
	Exclude []string `json:"exclude,omitempty"`
}

// applyProjectSettings は root の .grepnavi に書かれたプロジェクト設定を
// 検索側へ反映する。root が変わるところでは必ず呼ぶこと。
func applyProjectSettings(root string) {
	if root == "" {
		search.SetExcludes("", nil)
		return
	}
	cfg := readGrepnavi(filepath.Join(root, grepnaviFile))
	search.SetExcludes(root, cfg.Exclude)
}

func readGrepnavi(path string) grepnaviCfg {
	data, err := os.ReadFile(path)
	if err != nil {
		return grepnaviCfg{}
	}
	// new format（graphs だけを見ると、除外だけを書いたファイルが旧形式扱いで
	// 落ちる。旧形式は値が全部文字列なので、配列がどれか1つでもあれば新形式）
	var cfg grepnaviCfg
	if json.Unmarshal(data, &cfg) == nil && (cfg.Graphs != nil || cfg.Exclude != nil) {
		return cfg
	}
	// legacy format: {root, graph}
	var old map[string]string
	if json.Unmarshal(data, &old) == nil {
		c := grepnaviCfg{Root: old["root"]}
		if g := old["graph"]; g != "" {
			c.Graphs = []string{g}
		}
		return c
	}
	return grepnaviCfg{}
}

func writeGrepnavi(path string, cfg grepnaviCfg) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0644)
}

func (h *Handler) handleGrepnavi(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	root := h.root
	h.mu.RUnlock()

	p := filepath.Join(root, grepnaviFile)

	switch r.Method {
	case http.MethodGet:
		cfg := readGrepnavi(p)
		cfg.Root = root
		jsonOK(w, cfg)

	case http.MethodPost:
		// body: {root, graph} — graph を追加、または {graphs:[...]} で直接上書き。
		// exclude は省略と空配列を区別する（グラフだけを更新する呼び出しが
		// 除外設定を巻き添えで消さないように）
		var body struct {
			Root    string    `json:"root"`
			Graph   string    `json:"graph"`
			Graphs  []string  `json:"graphs"`
			Exclude *[]string `json:"exclude"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			jsonErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		cfg := readGrepnavi(p)
		cfg.Root = root
		if body.Graphs != nil {
			cfg.Graphs = body.Graphs
		} else if body.Graph != "" {
			exists := false
			for _, g := range cfg.Graphs {
				if filepath.Clean(g) == filepath.Clean(body.Graph) {
					exists = true
					break
				}
			}
			if !exists {
				cfg.Graphs = append(cfg.Graphs, body.Graph)
			}
		}
		if body.Exclude != nil {
			cfg.Exclude = *body.Exclude
		}
		if err := writeGrepnavi(p, cfg); err != nil {
			jsonErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		search.SetExcludes(root, cfg.Exclude)
		invalidateFilesCache() // ファイル一覧・ディレクトリ候補は除外前のものが残っている
		jsonOK(w, cfg)

	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// --- /api/root ---

// indexStatus は定義解決に使う索引の状態を返す。
//
// 索引が古いと定義ジャンプは古い行番号を返すが、結果自体は正常に見える。
// 呼び出し側（特に AI クライアント）が「この位置情報は信用できるか」を
// 判断できるよう、鮮度そのものと "いつ時点の判定か" を併せて返す。
func indexStatus(root string, ownWrite func(path string, mtime time.Time) bool) map[string]any {
	// stale 判定はファイル走査なので同期実行しない。前回結果を返しつつ、
	// 古ければ裏で取り直す（常駐運用では起動時の判定だけでは陳腐化する）。
	search.GtagsRefreshStaleAsync(root, ownWrite)

	msAgo := func(t time.Time) any {
		if t.IsZero() {
			return nil
		}
		return time.Since(t).Milliseconds()
	}
	gtags := map[string]any{
		"installed":            search.GtagsInPath(),
		"indexed":              search.GtagsIndexed(root),
		"stale":                search.GtagsIsStale(root),
		"stale_checked_ms_ago": msAgo(search.GtagsStaleCheckedAt(root)),
		"built_ms_ago":         msAgo(search.IndexBuiltAt(root, "GTAGS")),
	}
	ctags := map[string]any{
		"indexed":      search.CtagsIndexed(root),
		"built_ms_ago": msAgo(search.IndexBuiltAt(root, "tags")),
	}
	return map[string]any{"gtags": gtags, "ctags": ctags}
}

func (h *Handler) handleRoot(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		h.mu.RLock()
		root := h.root
		h.mu.RUnlock()
		// graph は調査再開用のダイジェスト。これが無いと AI は root / graph_list /
		// list_memos を別々に呼ぶことになるので、固定サイズの要約だけ同梱する。
		resp := map[string]any{"root": root, "index": indexStatus(root, h.store.IsOwnWrite), "graph": h.store.GetDigest(root)}
		// 除外が掛かっていると grep の結果と食い違う。宣言されているときだけ
		// 載せる（無いのが既定なので、空配列を毎回返しても意味が無い）
		if ex := search.Excludes(); len(ex) > 0 {
			resp["exclude"] = ex
		}
		// 前回の作業を退避したファイルがあれば「復元できる」ことを伝える。
		// 起動時は必ず空から始めるので、これが無いと前回分に戻る手段が見えない。
		if rec := h.store.Recover(); rec != nil {
			resp["recover"] = rec
		}
		jsonOK(w, resp)
	case http.MethodPost:
		var body struct {
			Root string `json:"root"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Root == "" {
			jsonErr(w, "root is required", http.StatusBadRequest)
			return
		}
		abs := filepath.Clean(body.Root)
		if !filepath.IsAbs(abs) {
			jsonErr(w, "absolute path required", http.StatusBadRequest)
			return
		}
		if _, err := os.Stat(abs); err != nil {
			jsonErr(w, "directory not found: "+abs, http.StatusBadRequest)
			return
		}
		h.mu.Lock()
		h.root = abs
		h.mu.Unlock()
		// pf.RootDir も in-memory で更新する（ディスク保存はしない）。これで saveas や
		// 新規グラフを保存したときに「今の検索ルート」が root_dir として書かれる。
		// 保存ありの SetRootDir を使うと、別 root のファイルを開いたまま root を変えた際に
		// そのファイルへ別 root を焼き付けてしまうため、NoSave 版を使う。
		h.store.SetRootDirNoSave(abs)
		applyProjectSettings(abs)
		invalidateFilesCache()
		slog.Debug("root changed", "abs", abs, "ctags_indexed", search.CtagsIndexed(abs))
		if search.CtagsIndexed(abs) {
			search.CtagsMacroWarmup(abs)
		}
		search.GtagsWarmupAsync(abs)
		jsonOK(w, map[string]string{"root": abs})
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

// --- /api/has-ignore ---

// handleHasIgnore は現在の検索ルートに .gitignore / .ignore / .rgignore があるかを返す。
// ripgrep はこれらを既定で尊重して暗黙にファイルを除外するため、GUI で「除外が効いている」
// ことに気づけるよう、マーカー表示の判定に使う。
func (h *Handler) handleHasIgnore(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	root := h.root
	h.mu.RUnlock()
	found := []string{}
	if root != "" {
		for _, name := range []string{".gitignore", ".ignore", ".rgignore"} {
			if fi, err := os.Stat(filepath.Join(root, name)); err == nil && !fi.IsDir() {
				found = append(found, name)
			}
		}
	}
	jsonOK(w, map[string]interface{}{"has": len(found) > 0, "files": found})
}

// --- /api/files ---

// handleFiles は rg --files でプロジェクト内のファイル一覧を返す。
// ?glob=*.c,*.h のように指定すると対象を絞れる。
// ?stream=1 で NDJSON (1 ファイル 1 行) を逐次 Flush する。指定なしは JSON array。
func (h *Handler) handleFiles(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	root := h.root
	h.mu.RUnlock()
	if root == "" {
		root = "."
	}
	glob := r.URL.Query().Get("glob")
	stream := r.URL.Query().Get("stream") == "1"
	filesCache.RLock()
	var cached []string
	hit := filesCache.root == root && filesCache.entries != nil
	if hit {
		cached, hit = filesCache.entries[glob]
	}
	filesCache.RUnlock()
	if hit {
		if stream {
			writeFilesNDJSON(w, cached)
		} else {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(cached)
		}
		return
	}
	args := []string{"--files"}
	for _, g := range strings.FieldsFunc(glob, func(r rune) bool { return r == ',' || r == ' ' }) {
		args = append(args, "--iglob", g) // 検索の「含めるファイル」と同じく大文字小文字を区別しない
	}
	args = append(args, search.RgIgnoreArgs()...)
	args = append(args, root)
	cmd := proc.Command("rg", args...)
	cmd.Dir = search.RgWorkDir() // 除外パターンは cwd 基準で照合される
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		jsonErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if err := cmd.Start(); err != nil {
		// rg が使えない場合は filepath.Walk でフォールバック
		var files []string
		filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
			if err != nil || info.IsDir() {
				return nil
			}
			base := filepath.Base(filepath.Dir(path))
			if base[0] == '.' || base == "node_modules" || base == "vendor" {
				return nil
			}
			if search.IsExcluded(path) {
				return nil
			}
			rel, _ := filepath.Rel(root, path)
			files = append(files, filepath.ToSlash(rel))
			return nil
		})
		setFilesCache(root, glob, files)
		if stream {
			writeFilesNDJSON(w, files)
		} else {
			jsonOK(w, files)
		}
		return
	}

	if stream {
		w.Header().Set("Content-Type", "application/x-ndjson")
		flusher, _ := w.(http.Flusher)
		enc := json.NewEncoder(w)
		seen := map[string]bool{}
		var files []string
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 256*1024), 256*1024)
		// 1 行ごとの Flush は TCP 過剰分割を招くので 256 行単位で纏める。
		const flushEvery = 256
		batched := 0
		for scanner.Scan() {
			l := scanner.Text()
			if l == "" {
				continue
			}
			if search.IsExcluded(l) {
				continue
			}
			rel, relErr := filepath.Rel(root, l)
			if relErr != nil {
				rel = l
			}
			rel = filepath.ToSlash(rel)
			if seen[rel] {
				continue
			}
			seen[rel] = true
			files = append(files, rel)
			if err := enc.Encode(rel); err != nil {
				break // client disconnect
			}
			batched++
			if batched >= flushEvery && flusher != nil {
				flusher.Flush()
				batched = 0
			}
		}
		cmd.Wait()
		if flusher != nil {
			flusher.Flush()
		}
		setFilesCache(root, glob, files)
		return
	}

	// rg 出力を1行ずつ処理してメモリコピーを削減
	seen := map[string]bool{}
	var files []string
	scanner := bufio.NewScanner(stdout)
	scanner.Buffer(make([]byte, 256*1024), 256*1024)
	for scanner.Scan() {
		l := scanner.Text()
		if l == "" {
			continue
		}
		if search.IsExcluded(l) {
			continue
		}
		rel, err := filepath.Rel(root, l)
		if err != nil {
			rel = l
		}
		rel = filepath.ToSlash(rel)
		if seen[rel] {
			continue
		}
		seen[rel] = true
		files = append(files, rel)
	}
	cmd.Wait()

	setFilesCache(root, glob, files)

	// json.NewEncoder で直接書き出し（json.Marshal の中間バッファを省略）
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(files)
}

func writeFilesNDJSON(w http.ResponseWriter, files []string) {
	w.Header().Set("Content-Type", "application/x-ndjson")
	enc := json.NewEncoder(w)
	for _, f := range files {
		if err := enc.Encode(f); err != nil {
			return
		}
	}
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}
}

// --- /api/dirs ---

func (h *Handler) handleDirs(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	root := h.root
	h.mu.RUnlock()
	if root == "" {
		root = "."
	}
	dirsCache.Lock()
	if dirsCache.root == root && dirsCache.dirs != nil {
		dirs := dirsCache.dirs
		dirsCache.Unlock()
		jsonOK(w, dirs)
		return
	}
	dirsCache.Unlock()

	// WalkDir は Walk と違い各エントリの lstat を発行しない（DirEntry で判定できる）
	var dirs []string
	filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		// 隠しディレクトリ・よくある無関係ディレクトリはスキップ
		if base := d.Name(); path != root && (base[0] == '.' || base == "node_modules" || base == "vendor" || base == "__pycache__") {
			return filepath.SkipDir
		}
		// 除外したディレクトリは、その配下ごと候補から外す
		if path != root && search.IsExcludedDir(path) {
			return filepath.SkipDir
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return nil
		}
		dirs = append(dirs, filepath.ToSlash(rel))
		return nil
	})
	dirsCache.Lock()
	dirsCache.root = root
	dirsCache.dirs = dirs
	dirsCache.Unlock()
	jsonOK(w, dirs)
}

// --- /api/browse ---

// handleBrowse はディレクトリ内容を返す。
// ?path=<dir>&ext=.json でファイルを拡張子フィルタリングできる。
func (h *Handler) handleBrowse(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	dir := q.Get("path")
	ext := q.Get("ext") // e.g. ".json"

	pick := q.Get("pick") == "1" // ルート選択ダイアログからの呼び出し
	explicitPath := dir != ""
	if dir == "" {
		if exe, err := os.Executable(); err == nil {
			dir = filepath.Dir(exe)
		} else {
			dir = "."
		}
	}
	dir = filepath.Clean(dir)

	if explicitPath && !pick {
		h.mu.RLock()
		root := filepath.Clean(h.root)
		h.mu.RUnlock()
		if !strings.HasPrefix(dir+string(filepath.Separator), root+string(filepath.Separator)) {
			jsonErr(w, "path outside root", http.StatusForbidden)
			return
		}
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		jsonErr(w, err.Error(), http.StatusBadRequest)
		return
	}

	var dirs, files []string
	for _, e := range entries {
		name := e.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if e.IsDir() {
			dirs = append(dirs, name)
		} else if ext == "" || strings.EqualFold(filepath.Ext(name), ext) {
			files = append(files, name)
		}
	}

	parent := filepath.Dir(dir)
	if parent == dir {
		parent = "" // ドライブルート等、これ以上上がれない
	}

	jsonOK(w, map[string]any{
		"path":   filepath.ToSlash(dir),
		"parent": filepath.ToSlash(parent),
		"dirs":   dirs,
		"files":  files,
	})
}

// --- /api/drives ---

// handleDrives はルート選択でドライブのルートより上に出す「PC」の段の中身を返す。
func (h *Handler) handleDrives(w http.ResponseWriter, r *http.Request) {
	jsonOK(w, map[string]any{"drives": listDrives()})
}

// --- /api/pick-dir ---

func (h *Handler) handlePickDir(w http.ResponseWriter, r *http.Request) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = proc.Command("powershell", "-NoProfile", "-Command",
			`Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = 'プロジェクトルートを選択'; if($d.ShowDialog() -eq 'OK'){$d.SelectedPath}`)
	case "darwin":
		cmd = proc.Command("osascript", "-e", "POSIX path of (choose folder with prompt \"プロジェクトルートを選択\")")
	default:
		// Linux: zenity を試みる
		cmd = proc.Command("zenity", "--file-selection", "--directory", "--title=プロジェクトルートを選択")
	}
	out, err := cmd.Output()
	if err != nil {
		// キャンセルまたはコマンドなし
		jsonOK(w, map[string]string{"path": ""})
		return
	}
	path := strings.TrimSpace(string(out))
	jsonOK(w, map[string]string{"path": path})
}

// --- /api/new-window ---

// handleNewWindow は空きポートで新しいプロセスを起動し URL を返す。
func (h *Handler) handleNewWindow(w http.ResponseWriter, r *http.Request) {
	port, err := findFreePort(8081)
	if err != nil {
		jsonErr(w, err.Error(), http.StatusInternalServerError)
		return
	}

	exe, err := os.Executable()
	if err != nil {
		jsonErr(w, "executable not found: "+err.Error(), http.StatusInternalServerError)
		return
	}

	h.mu.RLock()
	root := h.root
	h.mu.RUnlock()

	graphPath := filepath.Join(filepath.Dir(exe), fmt.Sprintf("graph-%d.json", port))
	// 新しいウィンドウは常に空のグラフで開く（前回分は復元ファイルへ退避される）
	args := []string{"-port", strconv.Itoa(port), "-root", root, "-graph", graphPath, "-reset-graph", "-no-browser"}
	if h.desktopWindows {
		// デスクトップモードでは子プロセス自身が枠なしの WebView2 窓を開く
		// （トレイ起動時の1枚目と同じ経路）。ここでクライアントにも
		// window.open させると、WebView2 の外＝既定ブラウザに投げられて
		// URL 欄つきの窓がもう1枚出る。窓は子に任せ、応答でそれを伝える。
		args = append(args, "-tray")
	}
	cmd := proc.Command(exe, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		jsonErr(w, "failed to launch: "+err.Error(), http.StatusInternalServerError)
		return
	}

	jsonOK(w, map[string]any{
		"url": fmt.Sprintf("http://localhost:%d", port),
		// true = 子が自分で窓を開く。クライアントは window.open しない
		"own_window": h.desktopWindows,
	})
}

func findFreePort(start int) (int, error) {
	for port := start; port < start+100; port++ {
		ln, err := net.Listen("tcp", fmt.Sprintf(":%d", port))
		if err == nil {
			ln.Close()
			return port, nil
		}
	}
	return 0, fmt.Errorf("no available port found in range %d-%d", start, start+99)
}

func openInEditor(file, line, editorTmpl string) error {
	if editorTmpl == "" {
		editorTmpl = "code --goto {file}:{line}"
	}
	if line == "" {
		line = "1"
	}
	quotedFile := `"` + file + `"`
	// "{file}" と書いてあっても {file} と書いてあっても両方クォート済みパスに置換
	cmdStr := strings.ReplaceAll(editorTmpl, `"{file}"`, quotedFile)
	cmdStr = strings.ReplaceAll(cmdStr, `{file}`, quotedFile)
	cmdStr = strings.ReplaceAll(cmdStr, `{line}`, line)
	parts := splitShellWords(cmdStr)
	if len(parts) == 0 {
		return nil
	}
	// Windows の `code` は code.cmd シムで、cmd.exe → node.exe → 本体の3段連鎖に
	// なる。実測でシム経由 184ms / 本体直接 27ms。EDR のある環境では子プロセス
	// 起動ごとにスキャンが入るため、この連鎖がそのまま秒単位の体感遅延になる。
	if strings.EqualFold(parts[0], "code") {
		if exe := vscodeExePath(); exe != "" {
			parts[0] = exe
		}
	}
	// 名前だけのコマンドは開くたびに PATH 全体を歩く。ネットワークドライブが
	// PATH に混ざる環境では走査自体が秒単位になるので、解決結果を覚えておく。
	parts[0] = resolveEditorBin(parts[0])
	proc.Command(parts[0], parts[1:]...).Start()
	return nil
}

// resolveEditorBin はエディタコマンド名を絶対パスへ1回だけ解決して記憶する。
// 見つからない名前はそのまま返し、起動時のエラーに任せる（PATH が後から
// 直る環境よりも、毎回の走査を確実に消すことを優先する）。
var _editorBin sync.Map // name → 絶対パス

func resolveEditorBin(name string) string {
	if filepath.IsAbs(name) {
		return name
	}
	if v, ok := _editorBin.Load(name); ok {
		return v.(string)
	}
	resolved := name
	if p, err := exec.LookPath(name); err == nil {
		resolved = p
	}
	_editorBin.Store(name, resolved)
	return resolved
}

var _vscodeExe struct {
	once sync.Once
	path string
}

// vscodeExePath は code.cmd シムの位置から VS Code 本体 (Code.exe) を割り出す。
// 見つからなければ空を返し、呼び出し側はシムのまま起動する。
func vscodeExePath() string {
	_vscodeExe.once.Do(func() {
		shim, err := exec.LookPath("code")
		if err != nil {
			return
		}
		_vscodeExe.path = vscodeExeFromShim(shim)
	})
	return _vscodeExe.path
}

// vscodeExeFromShim はシムのパスが <root>/bin/code.cmd 形式のとき <root>/Code.exe を
// 返す。シムでない (本体や別物の code コマンド) 場合は空。
func vscodeExeFromShim(shim string) string {
	ext := strings.ToLower(filepath.Ext(shim))
	if ext != ".cmd" && ext != ".bat" {
		return ""
	}
	exe := filepath.Join(filepath.Dir(filepath.Dir(shim)), "Code.exe")
	if fi, err := os.Stat(exe); err == nil && !fi.IsDir() {
		return exe
	}
	return ""
}

// splitShellWords はダブルクォートを考慮してコマンド文字列をトークンに分割する。
func splitShellWords(s string) []string {
	var parts []string
	var cur strings.Builder
	inQuote := false
	for _, r := range s {
		switch {
		case r == '"':
			inQuote = !inQuote
		case r == ' ' && !inQuote:
			if cur.Len() > 0 {
				parts = append(parts, cur.String())
				cur.Reset()
			}
		default:
			cur.WriteRune(r)
		}
	}
	if cur.Len() > 0 {
		parts = append(parts, cur.String())
	}
	return parts
}

// revealInExplorer はファイルをOSのファイルマネージャで選択状態で開く。
func revealInExplorer(file string) error {
	switch runtime.GOOS {
	case "windows":
		cmd := proc.Command("explorer", "/select,"+filepath.FromSlash(file))
		cmd.Start()
	case "darwin":
		cmd := proc.Command("open", "-R", file)
		cmd.Start()
	default:
		cmd := proc.Command("xdg-open", filepath.Dir(file))
		cmd.Start()
	}
	return nil
}

func sanitizeUTF8(s string) string {
	if utf8.ValidString(s) {
		return s
	}
	b := []byte(s)
	var out strings.Builder
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		if r == utf8.RuneError && size == 1 {
			out.WriteRune('?')
		} else {
			out.WriteRune(r)
		}
		b = b[size:]
	}
	return out.String()
}
