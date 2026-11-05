package search

import (
	"strings"
	"testing"
)

func TestStatementEnd(t *testing.T) {
	src := strings.Split(strings.TrimLeft(`
int f(void)
{
    result = fetch_value(context,
                         item_table[index],
                         property,
                         output_buffer);
    if (ok) {
        x = 1;
    }
    /* a comment that
       continues */
    y = 2;
#define LOG(fmt, ...) \
    printf(fmt, \
           __VA_ARGS__)
    z = g("a(b", ')', /* ( */ 3); // (
    return x;
}
`, "\n"), "\n")
	cases := []struct {
		line, want int
		reason     string
	}{
		{0, 0, ""},
		{1, 1, ""},                    // 関数のシグネチャの直後
		{2, 2, ""},                    // { の直後
		{3, 6, "open parenthesis"},    // 複数行の呼び出しの 1 行目
		{4, 6, "open parenthesis"},    // 途中の引数
		{5, 6, "open parenthesis"},    // 最後の引数の手前
		{6, 6, ""},                    // ); の直後は切れ目
		{7, 7, ""},                    // { の直後
		{8, 8, ""},                    // 文の直後
		{10, 11, "block comment"},     // コメントが次の行へ続く
		{11, 11, ""},                  // コメントが閉じた行
		{13, 15, "line continuation"}, // #define の 1 行目
		{14, 15, "line continuation"}, // 続きの途中
		{15, 15, ""},                  // マクロの最後の行
		{16, 16, ""},                  // 文字列・文字・コメント内の括弧は数えない
		{17, 17, ""},
	}
	for _, c := range cases {
		got, reason := StatementEnd(src, c.line)
		if got != c.want || reason != c.reason {
			t.Errorf("line %d: got (%d, %q), want (%d, %q)", c.line, got, reason, c.want, c.reason)
		}
	}
}

// マクロが括弧を隠しても、`;` `{` `}` で終わる行で深さを戻すので、その後の
// 普通の文が「途中」扱いにならない。
func TestStatementEndRecoversFromUnbalancedMacro(t *testing.T) {
	src := []string{
		"#define OPEN (",
		"int f(void)",
		"{",
		"    x = OPEN 1);",
		"    y = 2;",
		"    z = h(1,",
		"          2);",
		"}",
	}
	if got, r := StatementEnd(src, 5); got != 5 || r != "" {
		t.Errorf("after a complete statement: got (%d, %q), want (5, \"\")", got, r)
	}
	if got, r := StatementEnd(src, 6); got != 7 || r != "open parenthesis" {
		t.Errorf("inside the call: got (%d, %q), want (7, open parenthesis)", got, r)
	}
}

// for の頭を複数行に割ると `;` が括弧の中に来る。そこは切れ目ではない。
// CRLF の行末も同じ答えになる。
func TestStatementEndForHeaderAndCRLF(t *testing.T) {
	src := []string{
		"\tfor (i = 0;\r",
		"\t     i < n;\r",
		"\t     i++) {\r",
		"\t\tx = f(i);\r",
		"\t}\r",
	}
	for _, c := range []struct{ line, want int }{{1, 3}, {2, 3}, {3, 3}, {4, 4}, {5, 5}} {
		if got, _ := StatementEnd(src, c.line); got != c.want {
			t.Errorf("line %d: got %d, want %d", c.line, got, c.want)
		}
	}
	if _, r := StatementEnd(src, 1); r != "open parenthesis" {
		t.Errorf("reason = %q", r)
	}
}

// 閉じないままファイルが終わる構文は判定できないので、切れ目として扱う。
func TestStatementEndUnclosedAtEOF(t *testing.T) {
	src := []string{"x = f(1,", "      2"}
	if got, r := StatementEnd(src, 1); got != 1 || r != "" {
		t.Errorf("got (%d, %q), want (1, \"\")", got, r)
	}
}
