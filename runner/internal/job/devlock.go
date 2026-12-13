package job

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"syscall"
	"time"
)

var unsafeLockName = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// lockDevice は実機ごとの排他の鍵を取る（同じ Runner の別のジョブが同じ実機に入れている間は待つ）。
// 鍵のファイルは作業場所の親（Runner 専用のディレクトリ）に置く。ctx が切れたら諦める。
func lockDevice(ctx context.Context, dir, deviceID string) (func(), error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, ".device-"+unsafeLockName.ReplaceAllString(deviceID, "_")+".lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			_ = f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
	}
}
