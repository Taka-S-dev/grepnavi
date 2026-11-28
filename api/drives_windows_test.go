package api

import (
	"os"
	"slices"
	"strings"
	"testing"
)

func TestListDrivesIncludesSystemDrive(t *testing.T) {
	sys := strings.ToUpper(os.Getenv("SystemDrive"))
	if sys == "" {
		t.Skip("SystemDrive が無い")
	}
	got := listDrives()
	if !slices.Contains(got, sys) {
		t.Errorf("listDrives() = %v, %s を含まない", got, sys)
	}
	if !slices.IsSorted(got) {
		t.Errorf("listDrives() が A→Z の順でない: %v", got)
	}
}
