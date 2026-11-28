//go:build !windows

package api

// ドライブ文字の無い OS では / が頂点なので、一覧の段は無い。
func listDrives() []string { return []string{} }
