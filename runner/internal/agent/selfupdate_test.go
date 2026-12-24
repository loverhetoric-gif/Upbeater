package agent

import (
	"context"
	"io"
	"log"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/loverhetoric-gif/Upbeater/runner/internal/config"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/fakehub"
)

func put(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// 入れ替えた物が確かめられないまま 3 回起動したら、4 回目で直前の物に戻す
func TestGuardRestoresPrevious(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "upbeater-runner")
	put(t, bin, "new")
	put(t, bin+".previous", "old")
	put(t, bin+".unconfirmed", "0")
	for i := 1; i <= 3; i++ {
		if restored, err := Guard(bin); restored || err != nil {
			t.Fatalf("%d 回目は戻さない：%v %v", i, restored, err)
		}
	}
	if restored, err := Guard(bin); !restored || err != nil {
		t.Fatalf("4 回目は戻す：%v %v", restored, err)
	}
	if read(t, bin) != "old" {
		t.Fatal("直前の物に戻っていない")
	}
	if restored, err := Guard(bin); restored || err != nil {
		t.Fatalf("戻した後は何もしない：%v %v", restored, err)
	}
}

func startAgent(t *testing.T, url, token, bin string, wait time.Duration) error {
	t.Helper()
	cfg := &config.Config{HubURL: url, Token: token, Labels: []string{"linux"}, Isolation: "dir", StateDir: t.TempDir()}
	a := New(cfg, "test", log.New(io.Discard, "", 0))
	a.PollInterval = 50 * time.Millisecond
	a.Binary = bin
	a.UnconfirmedTimeout = 300 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	return a.Run(ctx)
}

// ジョブを受け取りに行けたら、確かめ済みとして印を消す
func TestConfirmsAfterClaim(t *testing.T) {
	h := fakehub.New()
	t.Cleanup(h.Close)
	bin := filepath.Join(t.TempDir(), "upbeater-runner")
	put(t, bin, "new")
	put(t, bin+".unconfirmed", "1")
	if err := startAgent(t, h.URL, h.Token, bin, time.Second); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(bin + ".unconfirmed"); !os.IsNotExist(err) {
		t.Fatalf("印が残っている：%v", err)
	}
}

// 受け取りに行けないままなら、エラーで終わる（起こし直しを数えて直前に戻すため）
func TestExitsWhenUnconfirmedCannotClaim(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "upbeater-runner")
	put(t, bin, "new")
	put(t, bin+".unconfirmed", "1")
	if err := startAgent(t, "http://127.0.0.1:1", "x", bin, 20*time.Second); err == nil {
		t.Fatal("エラーで終わるはず")
	}
}
