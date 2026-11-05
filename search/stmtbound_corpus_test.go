package search

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// 実物のツリーで文の切れ目の判定を確かめる（GREPNAVI_CORPUS にルートを渡したときだけ）。
// 不変条件: `{` `}` で終わる行（コメント中でも \ 継続中でもない行）は必ず切れ目。
// `;` で終わる行もほぼ切れ目だが、for の頭を割った形では括弧の中に来るので、
// 不変条件にはせず件数と例を出して目で見る。複数行の呼び出しの最後の行は `;` で
// 終わるので、ここが多いと正しい挿入位置まで断っていることになる。
func TestStatementEndCorpus(t *testing.T) {
	root := os.Getenv("GREPNAVI_CORPUS")
	if root == "" {
		t.Skip("GREPNAVI_CORPUS が未設定")
	}
	total, inside, bad, semi := 0, 0, 0, 0
	byReason := map[string]int{}
	var samples, semiSamples []string
	filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".c") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		lines := strings.Split(string(b), "\n")
		st := scanBalance(lines)
		inBlock := false
		for i, raw := range lines {
			code, after := stripForBalance(raw, inBlock)
			total++
			end, reason := statementEndFrom(st, i+1)
			if reason != "" {
				inside++
				byReason[reason]++
				if len(samples) < 12 && reason == "open parenthesis" && (i%97 == 0) {
					rel, _ := filepath.Rel(root, p)
					samples = append(samples, rel+":"+strconv.Itoa(i+1)+" -> "+strconv.Itoa(end)+"  "+strings.TrimSpace(raw))
				}
			}
			tr := strings.TrimRight(code, " \t\r")
			cont := strings.HasSuffix(strings.TrimRight(raw, " \t\r"), "\\")
			if !inBlock && !after && !cont && tr != "" && reason != "" {
				switch tr[len(tr)-1] {
				case '{', '}':
					bad++
					if bad <= 10 {
						rel, _ := filepath.Rel(root, p)
						t.Errorf("切れ目のはずの行を途中と判定: %s:%d (%s -> %d) %q", rel, i+1, reason, end, strings.TrimSpace(raw))
					}
				case ';':
					semi++
					if len(semiSamples) < 10 {
						rel, _ := filepath.Rel(root, p)
						semiSamples = append(semiSamples, rel+":"+strconv.Itoa(i+1)+" -> "+strconv.Itoa(end)+"  "+strings.TrimSpace(raw))
					}
				}
			}
			inBlock = after
		}
		return nil
	})
	t.Logf("行 %d / 途中 %d (%.2f%%) %v / 不変条件違反 %d / ; で終わるのに途中 %d", total, inside, 100*float64(inside)/float64(max(total, 1)), byReason, bad, semi)
	for _, s := range samples {
		t.Log(s)
	}
	for _, s := range semiSamples {
		t.Log("; " + s)
	}
}
