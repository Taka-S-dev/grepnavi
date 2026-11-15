package graph

import (
	"fmt"
	"time"
)

// ExpandRequest はノード展開リクエスト。
type ExpandRequest struct {
	NodeID    string `json:"node_id"`
	Query     string `json:"query"`
	EdgeLabel string `json:"edge_label"` // e.g. "calls", "uses"
}

// ExpandResult は展開結果。
type ExpandResult struct {
	NewNodes []*Node `json:"new_nodes"`
	NewEdges []*Edge `json:"new_edges"`
}

// AddMatchAsNode は Match をノードとして追加し、parentID が指定されていればエッジも張る。
// label が空文字の場合はデフォルトラベル（ファイル名:行番号）を使用する。
// Store の外部から呼ばれる想定（ロックは AddNode/AddEdge に委譲）。
func (s *Store) AddMatchAsNode(m *Match, parentID, edgeLabel, label string) (*Node, *Edge, error) {
	return s.AddMatchAsNodeIn("", m, parentID, edgeLabel, label)
}

// AddMatchAsNodeIn は treeID のツリーへ足す（"" はアクティブ）。親はノードより先に
// 確かめる: ノードを足した後に親で失敗すると、失敗応答なのにノードが残る。
func (s *Store) AddMatchAsNodeIn(treeID string, m *Match, parentID, edgeLabel, label string) (*Node, *Edge, error) {
	if parentID != "" && !s.nodeExistsIn(treeID, parentID) {
		return nil, nil, fmt.Errorf("%w: %s", ErrParentNotFound, parentID)
	}
	if label == "" {
		label = fmt.Sprintf("%s:%d", shortPath(m.File), m.Line)
	}
	n := &Node{
		ID:       m.ID,
		Match:    *m,
		Label:    label,
		Tags:     []string{},
		Children: []string{},
		Expanded: true,
	}
	added, err := s.AddNodeIn(treeID, n)
	if err != nil {
		return nil, nil, err
	}

	if parentID == "" {
		return added, nil, nil
	}

	e := &Edge{
		ID:    edgeID(parentID, added.ID, edgeLabel),
		From:  parentID,
		To:    added.ID,
		Label: edgeLabel,
	}
	addedEdge, err := s.AddEdgeIn(treeID, e)
	if err != nil {
		return added, nil, err
	}
	return added, addedEdge, nil
}

func (s *Store) nodeExistsIn(treeID, nodeID string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	t := s.treeByID(treeID)
	if t == nil {
		return false
	}
	_, ok := t.Nodes[nodeID]
	return ok
}

func edgeID(from, to, label string) string {
	// 外部 API から 8 文字未満の短い ID も渡り得るため、固定 [:8] では panic する。
	return fmt.Sprintf("%s->%s[%s]@%d", head(from, 8), head(to, 8), label, time.Now().UnixNano())
}

func head(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
