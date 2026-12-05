package logship

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/loverhetoric-gif/Upbeater/runner/internal/hub"
)

// 複数のジョブを同時に動かす間、実行中のジョブの保持用のディレクトリには触らない
func TestRecoverExceptSkipsActiveJobs(t *testing.T) {
	root := t.TempDir()
	c := hub.New("http://127.0.0.1:1", "upb_r_x")
	s, err := New(c, root, "job-active", 1, "upb_j_x")
	if err != nil {
		t.Fatal(err)
	}
	s.Write("実行中のログ\n")
	name := SpoolName("job-active", 1)
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // 送信はしない（Hub に届かない）
	left := RecoverExcept(ctx, c, root, func(n string) bool { return n == name })
	if left != 1 {
		t.Fatalf("実行中のジョブは保持中として数えるべき：%d", left)
	}
	if _, err := os.Stat(filepath.Join(root, name, "meta.json")); err != nil {
		t.Fatalf("実行中のジョブの保持用のディレクトリを消してはいけない：%v", err)
	}
}
