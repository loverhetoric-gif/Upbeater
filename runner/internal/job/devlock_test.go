package job

import (
	"context"
	"testing"
	"time"
)

// 同じ実機の鍵は 1 件ずつしか取れず、離せば次が取れる。待ちは ctx で切れる
func TestLockDeviceSerializes(t *testing.T) {
	dir := t.TempDir()
	unlock, err := lockDevice(context.Background(), dir, "00008110-ABC/DEF")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	if _, err := lockDevice(ctx, dir, "00008110-ABC/DEF"); err == nil {
		t.Fatal("同じ実機の鍵が 2 つ取れました")
	}
	other, err := lockDevice(context.Background(), dir, "other-device")
	if err != nil {
		t.Fatalf("別の実機の鍵が取れません：%v", err)
	}
	other()
	unlock()
	again, err := lockDevice(context.Background(), dir, "00008110-ABC/DEF")
	if err != nil {
		t.Fatalf("離した後に鍵が取れません：%v", err)
	}
	again()
}
