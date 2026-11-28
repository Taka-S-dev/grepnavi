package api

import "syscall"

var procGetLogicalDrives = syscall.NewLazyDLL("kernel32.dll").NewProc("GetLogicalDrives")

// listDrives は割り当て済みのドライブ文字を "C:" の形で返す。
// 各ドライブには触れない。切れたネットワークドライブや空の光学ドライブは
// 触るだけで待たされるので、一覧を出す段では割り当ての有無だけを見る。
func listDrives() []string {
	mask, _, _ := procGetLogicalDrives.Call()
	drives := []string{}
	for i := 0; i < 26; i++ {
		if mask&(1<<i) != 0 {
			drives = append(drives, string(rune('A'+i))+":")
		}
	}
	return drives
}
