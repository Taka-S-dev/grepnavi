package graph

import (
	"errors"
	"testing"
)

// 別のタブへ足すとき、人が見ているタブは変わらない。同じ名前を 2 度頼んでも
// タブは増えず、大文字小文字だけ違う名前も同じタブに寄せる。
func TestEnsureTreeDoesNotSwitchActive(t *testing.T) {
	s := newTestStore(t)
	active := s.activeTree().ID

	meta, created, err := s.EnsureTree("TLS handshake")
	if err != nil || !created {
		t.Fatalf("EnsureTree: created=%v err=%v", created, err)
	}
	if s.activeTree().ID != active {
		t.Fatalf("active tree switched to %s", s.activeTree().ID)
	}
	again, created, err := s.EnsureTree("tls handshake")
	if err != nil || created || again.ID != meta.ID {
		t.Fatalf("second EnsureTree: id=%s (want %s) created=%v err=%v", again.ID, meta.ID, created, err)
	}
	if len(s.pf.Trees) != 2 {
		t.Fatalf("trees = %d, want 2", len(s.pf.Trees))
	}
}

// active でないタブに置いたノードにも、メモの更新・親の付け替え・削除が届く。
// ID だけで操作する MCP は、ノードがどのタブにあるかを知らない。
func TestNodeOperationsFollowTheNodeAcrossTrees(t *testing.T) {
	s := newTestStore(t)
	meta, _, err := s.EnsureTree("other")
	if err != nil {
		t.Fatal(err)
	}
	m := Match{ID: "p1", File: `C:\proj\src\a.c`, Line: 10}
	parent, _, err := s.AddMatchAsNodeIn(meta.ID, &m, "", "ref", "")
	if err != nil {
		t.Fatal(err)
	}
	c := Match{ID: "c1", File: `C:\proj\src\a.c`, Line: 20}
	child, edge, err := s.AddMatchAsNodeIn(meta.ID, &c, parent.ID, "ref", "")
	if err != nil || edge == nil {
		t.Fatalf("child: edge=%v err=%v", edge, err)
	}
	if n := len(s.activeTree().Nodes); n != 0 {
		t.Fatalf("active tree got %d nodes, want 0", n)
	}
	if _, err := s.UpdateNode(child.ID, func(n *Node) { n.Memo = "[verified] x" }); err != nil {
		t.Fatalf("UpdateNode across trees: %v", err)
	}
	if err := s.Reparent(child.ID, "", ""); err != nil {
		t.Fatalf("Reparent across trees: %v", err)
	}
	if err := s.DeleteNode(child.ID); err != nil {
		t.Fatalf("DeleteNode across trees: %v", err)
	}
	other, _ := s.GetTreeResponse("other")
	if _, ok := other.Nodes[child.ID]; ok {
		t.Fatalf("child still present after delete")
	}
	if other.Nodes[parent.ID] == nil {
		t.Fatalf("parent vanished")
	}
}

// 親が別のタブにあるノードは断る。通すと、見えないところに親の無い辺が残る。
// 断るのはノードを足す前で、失敗応答の後にノードだけ残ることはない。
func TestAddMatchAsNodeInRejectsParentFromAnotherTree(t *testing.T) {
	s := newTestStore(t)
	addNode(t, s, "root", "main:10", "")
	meta, _, err := s.EnsureTree("other")
	if err != nil {
		t.Fatal(err)
	}
	m := Match{ID: "c1", File: `C:\proj\src\a.c`, Line: 20}
	_, _, err = s.AddMatchAsNodeIn(meta.ID, &m, "root", "ref", "")
	if !errors.Is(err, ErrParentNotFound) {
		t.Fatalf("err = %v, want ErrParentNotFound", err)
	}
	other, _ := s.GetTreeResponse("other")
	if len(other.Nodes) != 0 {
		t.Fatalf("node was added despite the rejected parent: %v", other.Nodes)
	}
}

// タブが 2 つ以上あるときだけ、要約にタブの一覧が入る。
func TestDigestListsTabsOnlyWhenSeveral(t *testing.T) {
	s := newTestStore(t)
	addNode(t, s, "n1", "main:10", "")
	if d := s.GetDigest(testRoot); d.Tabs != nil {
		t.Fatalf("single tree should not list tabs: %+v", d.Tabs)
	}
	if _, _, err := s.EnsureTree("other"); err != nil {
		t.Fatal(err)
	}
	d := s.GetDigest(testRoot)
	if len(d.Tabs) != 2 || !d.Tabs[0].Active || d.Tabs[0].Nodes != 1 || d.Tabs[1].Name != "other" || d.Tabs[1].Active {
		t.Fatalf("tabs = %+v", d.Tabs)
	}
}
