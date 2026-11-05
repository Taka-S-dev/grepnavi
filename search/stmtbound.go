package search

import "strings"

// StatementEnd は line 行目（1-indexed）の直後が「行を足してよい切れ目」かを判定し、
// 切れ目でなければ、いま続いている構文が終わる行番号と理由を返す。切れ目なら
// line と "" を返す。line=0（先頭挿入）は常に切れ目。
//
// デバッグ行の挿入は行単位で、構文を見ずに N 行目の直後へ足していた。複数行に
// 割った関数呼び出しの途中（引数の間）に printf が入り、ビルドが壊れた事例が
// あったので、次の 3 つを「途中」として扱う:
//   - 丸括弧・角括弧が閉じていない（複数行の呼び出し・条件式・初期化子）
//   - ブロックコメントが次の行へ続いている
//   - 行末が \ で次の行へ続いている（複数行マクロ）
//
// 波括弧は数えない。`{` や `}` の直後は文の切れ目として正しく、ブロックの
// 中へ入れるのが挿入の普通の使い方だからである。
func StatementEnd(lines []string, line int) (endsAt int, reason string) {
	if line <= 0 || line > len(lines) {
		return line, ""
	}
	return statementEndFrom(scanBalance(lines), line)
}

// balanceState は各行の終わりでの状態。
type balanceState struct {
	depth   int  // 閉じていない ( と [ の数
	inBlock bool // ブロックコメントの中
	cont    bool // 行末が \ で次の行へ続く
}

// scanBalance はファイル先頭から 1 回だけ走査して、各行の終わりの状態を返す。
//
// 括弧の深さはファイル先頭から数えるが、`#define OPEN (` のようにマクロが
// 括弧を隠すと以後の深さが狂う。行末が `{` `}` `;` の行で深さを 0 に戻し
// （C では文の終わりに括弧が開いたままになることはない）、狂いをその文の中に
// 閉じ込める。例外は `for (a;` のように for の頭を複数行に割った形で、`;` が
// 括弧の中にある（linux の arch/alpha で実際にあった）。for が開いた括弧の
// 中では `;` で戻さない。ディレクティブ行は括弧を数えない。
// 行末の \r は落とす: CRLF のファイルでは行が \r で終わり、`;` の判定が
// 一度も当たらなくなる。
func scanBalance(lines []string) []balanceState {
	out := make([]balanceState, len(lines))
	depth := 0
	inFor := false // 深さ 0 から開いた括弧が for のものか
	inBlock := false
	cont := false
	for i, raw := range lines {
		code, blockAfter := stripForBalance(raw, inBlock)
		trimmed := strings.TrimRight(code, " \t\r")
		directive := !cont && strings.HasPrefix(strings.TrimLeft(code, " \t"), "#")
		if !directive {
			for j := 0; j < len(trimmed); j++ {
				switch trimmed[j] {
				case '(', '[':
					if depth == 0 {
						inFor = opensFor(trimmed[:j])
					}
					depth++
				case ')', ']':
					if depth > 0 {
						depth--
					}
				}
			}
		}
		if !blockAfter && !directive && trimmed != "" {
			switch c := trimmed[len(trimmed)-1]; {
			case c == '{' || c == '}' || (c == ';' && !inFor):
				depth = 0
			}
		}
		if depth == 0 {
			inFor = false
		}
		contAfter := strings.HasSuffix(strings.TrimRight(raw, " \t\r"), "\\")
		out[i] = balanceState{depth: depth, inBlock: blockAfter, cont: contAfter}
		inBlock = blockAfter
		cont = contAfter
	}
	return out
}

// opensFor は括弧の直前までのコードが `for` で終わっているか（`for (` の頭）。
func opensFor(before string) bool {
	b := strings.TrimRight(before, " \t")
	if !strings.HasSuffix(b, "for") {
		return false
	}
	if len(b) == 3 {
		return true
	}
	c := b[len(b)-4]
	return !(c == '_' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z')
}

func statementEndFrom(st []balanceState, line int) (endsAt int, reason string) {
	if line <= 0 || line > len(st) {
		return line, ""
	}
	s := st[line-1]
	switch {
	case s.inBlock:
		reason = "block comment"
	case s.cont:
		reason = "line continuation"
	case s.depth > 0:
		reason = "open parenthesis"
	default:
		return line, ""
	}
	for k := line; k < len(st); k++ {
		if !st[k].inBlock && !st[k].cont && st[k].depth == 0 {
			return k + 1, reason
		}
	}
	// 閉じないままファイルが終わる: 判定できないので切れ目として扱う
	return line, ""
}

// stripForBalance は 1 行からコメントと文字列・文字リテラルの中身を落とし、
// 括弧を数えてよい部分だけを返す。第 2 戻り値は行末でブロックコメントの中に
// いるか。
func stripForBalance(line string, inBlock bool) (string, bool) {
	var b strings.Builder
	inStr, inChar := false, false
	for j := 0; j < len(line); j++ {
		c := line[j]
		switch {
		case inBlock:
			if c == '*' && j+1 < len(line) && line[j+1] == '/' {
				inBlock = false
				j++
			}
		case inStr, inChar:
			if c == '\\' {
				j++
				continue
			}
			if (inStr && c == '"') || (inChar && c == '\'') {
				inStr, inChar = false, false
			}
		case c == '/' && j+1 < len(line) && line[j+1] == '*':
			inBlock = true
			j++
		case c == '/' && j+1 < len(line) && line[j+1] == '/':
			return b.String(), false
		case c == '"':
			inStr = true
		case c == '\'':
			inChar = true
		default:
			b.WriteByte(c)
		}
	}
	return b.String(), inBlock
}
