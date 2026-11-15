package api

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"grepnavi/graph"
)

// MCP が tree を名指しして足すと、そのタブが無ければ作られ、アクティブなタブは
// 変わらない。?tree= で切り替えずにそのタブの中身を見られる。
func TestAddNodeToNamedTreeKeepsActiveTab(t *testing.T) {
	dir := t.TempDir()
	st := graph.NewStore(filepath.Join(dir, "g.json"), dir)
	t.Cleanup(st.Close)
	h := &Handler{store: st, root: dir, events: NewEventBus()}
	activeID := st.GetGraphResponse().ID

	post := func(body string) (int, map[string]any) {
		rec := httptest.NewRecorder()
		h.handleNode(rec, httptest.NewRequest("POST", "/api/graph/node", bytes.NewBufferString(body)))
		var out map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		return rec.Code, out
	}

	code, out := post(`{"match":{"id":"n1","file":"a.c","line":3},"tree":"別の話題"}`)
	if code != 200 {
		t.Fatalf("status = %d, body = %v", code, out)
	}
	tree, _ := out["tree"].(map[string]any)
	if tree == nil || tree["created"] != true || tree["name"] != "別の話題" {
		t.Fatalf("tree info = %v", out["tree"])
	}

	g := st.GetGraphResponse()
	if g.ID != activeID || len(g.Nodes) != 0 {
		t.Fatalf("active tab changed or received the node: id=%s nodes=%d", g.ID, len(g.Nodes))
	}
	if len(g.Trees) != 2 || g.Trees[1].NodeCount != 1 {
		t.Fatalf("trees = %+v", g.Trees)
	}

	// 2 回目は同じタブへ入り、created=false
	code, out = post(`{"match":{"id":"n2","file":"a.c","line":4},"tree":"別の話題","parent_id":"n1"}`)
	if code != 200 || out["tree"].(map[string]any)["created"] != false {
		t.Fatalf("second add: status=%d tree=%v", code, out["tree"])
	}

	rec := httptest.NewRecorder()
	h.handleGraph(rec, httptest.NewRequest("GET", "/api/graph?tree="+"%E5%88%A5%E3%81%AE%E8%A9%B1%E9%A1%8C", nil))
	var other graph.GraphResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &other); err != nil || rec.Code != 200 {
		t.Fatalf("GET ?tree: status=%d err=%v", rec.Code, err)
	}
	if len(other.Nodes) != 2 || other.Nodes["n1"].Children[0] != "n2" {
		t.Fatalf("other tab = %+v", other.Nodes)
	}
	if st.GetGraphResponse().ID != activeID {
		t.Fatalf("GET ?tree switched the active tab")
	}

	rec = httptest.NewRecorder()
	h.handleGraph(rec, httptest.NewRequest("GET", "/api/graph?tree=nothing", nil))
	if rec.Code != 404 {
		t.Fatalf("unknown tab: status = %d", rec.Code)
	}
}

// 親がアクティブなタブにあるノードを、別のタブへの追加で指すと 400。
func TestAddNodeToNamedTreeRejectsForeignParent(t *testing.T) {
	dir := t.TempDir()
	st := graph.NewStore(filepath.Join(dir, "g.json"), dir)
	t.Cleanup(st.Close)
	h := &Handler{store: st, root: dir, events: NewEventBus()}

	rec := httptest.NewRecorder()
	h.handleNode(rec, httptest.NewRequest("POST", "/api/graph/node", bytes.NewBufferString(`{"match":{"id":"root","file":"a.c","line":1}}`)))
	if rec.Code != 200 {
		t.Fatalf("root add: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.handleNode(rec, httptest.NewRequest("POST", "/api/graph/node", bytes.NewBufferString(`{"match":{"id":"c","file":"a.c","line":2},"tree":"other","parent_id":"root"}`)))
	if rec.Code != 400 {
		t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
	}
	other, ok := st.GetTreeResponse("other")
	if !ok || len(other.Nodes) != 0 {
		t.Fatalf("other tab = ok:%v nodes:%v", ok, other)
	}
}
