//go:build unix

// Package proc は手順のプロセスを起動し、子プロセスまで確実に終了させる。
//
//   - 手順は自分のプロセスグループで起動し、終了時はグループごと止める（TERM → 猶予 → KILL）
//   - setsid などでグループから抜けたプロセスも、環境変数の印（Marker）で探して止める
//     （Linux は /proc/<pid>/environ、macOS は ps -E）
//   - macOS は新しい版で他のプロセスの環境変数が読めない（ps -E・KERN_PROCARGS2 とも出ない。2026-12-15 に確かめた）ため、
//     手順の間 0.5 秒ごとと止める直前に、グループの子孫（親子の関係）を控え、止める時に控えたプロセスも止める。
//     控える前に親が終わって launchd に引き取られた物（0.5 秒より短い間に抜けて親が終わる物）は取りこぼす。
//     番号の使い回しで別のプロセスを止めないよう、起動の時刻が控えた時と同じ物だけを止める
package proc

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// MarkerEnv はジョブのプロセスに付ける印の環境変数名。
const MarkerEnv = "UPBEATER_JOB_MARK"

// Grace は TERM から KILL までの猶予。
var Grace = 5 * time.Second

// Group はジョブの間に起動したプロセスグループの集まり。
type Group struct {
	Marker string
	mu     sync.Mutex
	pgids  map[int]struct{}
	// seen は控えた子孫のプロセス（番号 → 起動の時刻）。macOS だけで使う
	seen map[int]string
	// active は実行中の手順のグループ。子孫を控えるのは実行中の物だけ（終わったグループの番号は使い回されうる）
	active map[int]struct{}
}

// NewGroup は印 marker のプロセスを管理する Group を作る。
func NewGroup(marker string) *Group {
	return &Group{Marker: marker, pgids: map[int]struct{}{}, seen: map[int]string{}, active: map[int]struct{}{}}
}

// trackTree は子孫を控えるか（環境変数の印で探せない macOS）
var trackTree = runtime.GOOS == "darwin"

// trackInterval は手順の間に子孫を控える間隔
const trackInterval = 500 * time.Millisecond

type procInfo struct {
	ppid, pgid int
	start      string
}

// snapshot は今のプロセスの一覧（番号 → 親・グループ・起動の時刻）。
func snapshot() map[int]procInfo {
	b, err := exec.Command("ps", "-axww", "-o", "pid=,ppid=,pgid=,lstart=").Output()
	if err != nil {
		return nil
	}
	out := map[int]procInfo{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 4 {
			continue
		}
		pid, e1 := strconv.Atoi(f[0])
		ppid, e2 := strconv.Atoi(f[1])
		pgid, e3 := strconv.Atoi(f[2])
		if e1 != nil || e2 != nil || e3 != nil {
			continue
		}
		out[pid] = procInfo{ppid: ppid, pgid: pgid, start: strings.Join(f[3:], " ")}
	}
	return out
}

// descendants は、グループ pgids に属するプロセスと控え済みのプロセス（起動の時刻が同じ物）、その子孫を snap から集める（自分自身は除く）。
func descendants(snap map[int]procInfo, pgids map[int]struct{}, known map[int]string, self int) map[int]string {
	found := map[int]string{}
	for pid, p := range snap {
		if _, ok := pgids[p.pgid]; ok && pid != self {
			found[pid] = p.start
		}
	}
	for pid, start := range known {
		if p, ok := snap[pid]; ok && p.start == start {
			found[pid] = start
		}
	}
	children := map[int][]int{}
	for pid, p := range snap {
		children[p.ppid] = append(children[p.ppid], pid)
	}
	queue := make([]int, 0, len(found))
	for pid := range found {
		queue = append(queue, pid)
	}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, c := range children[pid] {
			if _, ok := found[c]; ok || c == self {
				continue
			}
			found[c] = snap[c].start
			queue = append(queue, c)
		}
	}
	return found
}

// track はグループの子孫を控える（macOS のみ）。
func (g *Group) track() {
	if !trackTree {
		return
	}
	snap := snapshot()
	if snap == nil {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for pid, start := range descendants(snap, g.active, g.seen, os.Getpid()) {
		g.seen[pid] = start
	}
}

// trackedAlive は控えたプロセスのうち、起動の時刻が同じまま生きている物（番号の使い回しは除く）。
func (g *Group) trackedAlive() []int {
	if !trackTree {
		return nil
	}
	snap := snapshot()
	if snap == nil {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []int
	for pid, start := range g.seen {
		if p, ok := snap[pid]; ok && p.start == start {
			out = append(out, pid)
		} else {
			delete(g.seen, pid)
		}
	}
	return out
}

// Run はコマンドを実行し、終了コードを返す。ctx が終わったらグループごと止める。
// 終わった後も背景に残ったプロセスは、ジョブの終わりに KillAll で止める（次の手順で使えるよう残す）。
func (g *Group) Run(ctx context.Context, cmd *exec.Cmd) (int, error) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// 背景に残ったプロセスが出力をつかんだままでも、手順の終わりを待ち続けない
	if cmd.WaitDelay == 0 {
		cmd.WaitDelay = 2 * time.Second
	}
	if err := cmd.Start(); err != nil {
		return -1, err
	}
	pgid := cmd.Process.Pid
	g.mu.Lock()
	g.pgids[pgid] = struct{}{}
	g.active[pgid] = struct{}{}
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		delete(g.active, pgid)
		g.mu.Unlock()
	}()
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		var tick <-chan time.Time
		if trackTree {
			t := time.NewTicker(trackInterval)
			defer t.Stop()
			tick = t.C
		}
		for {
			select {
			case <-ctx.Done():
				g.track() // 止める前に子孫を控える（親が止まると子孫の親子の関係が切れる）
				terminate(pgid)
				return
			case <-tick:
				g.track()
			case <-done:
				return
			}
		}
	}()
	err := cmd.Wait()
	close(done)
	<-stopped // 打ち切りの時は、グループが止まり終えるまで待つ
	if ctx.Err() != nil {
		return -1, ctx.Err()
	}
	if errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState != nil {
		err = nil
		if !cmd.ProcessState.Success() {
			return cmd.ProcessState.ExitCode(), nil
		}
	}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			if ws, ok := ee.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				return 128 + int(ws.Signal()), nil
			}
			return ee.ExitCode(), nil
		}
		return -1, err
	}
	return 0, nil
}

// terminate はグループに TERM を送り、猶予の後に KILL を送る。
func terminate(pgid int) {
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	deadline := time.Now().Add(Grace)
	for time.Now().Before(deadline) {
		if syscall.Kill(-pgid, 0) != nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = syscall.Kill(-pgid, syscall.SIGKILL)
}

// KillAll はジョブのすべてのプロセス（グループと、印のついたプロセス）を止める。
func (g *Group) KillAll() {
	g.track()
	g.mu.Lock()
	pgids := make([]int, 0, len(g.pgids))
	for p := range g.pgids {
		pgids = append(pgids, p)
	}
	g.mu.Unlock()
	var wg sync.WaitGroup
	for _, p := range pgids {
		if syscall.Kill(-p, 0) == nil {
			wg.Add(1)
			go func(p int) { defer wg.Done(); terminate(p) }(p)
		}
	}
	wg.Wait()
	// グループから抜けたもの（印のついた物と、控えた子孫）：TERM → 猶予 → KILL
	escaped := func() []int { return append(FindMarked(g.Marker), g.trackedAlive()...) }
	pids := escaped()
	for _, p := range pids {
		_ = syscall.Kill(p, syscall.SIGTERM)
	}
	deadline := time.Now().Add(Grace)
	for len(pids) > 0 && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
		pids = escaped()
	}
	for _, p := range escaped() {
		_ = syscall.Kill(p, syscall.SIGKILL)
	}
}

// FindMarked は環境変数に印 MarkerEnv=marker を持つプロセスを探す（自分自身は除く）。
func FindMarked(marker string) []int {
	if marker == "" {
		return nil
	}
	needle := MarkerEnv + "=" + marker
	self := os.Getpid()
	var out []int
	if runtime.GOOS == "linux" {
		dirs, _ := filepath.Glob("/proc/[0-9]*")
		for _, d := range dirs {
			pid, err := strconv.Atoi(filepath.Base(d))
			if err != nil || pid == self {
				continue
			}
			env, err := os.ReadFile(filepath.Join(d, "environ"))
			if err != nil {
				continue
			}
			for _, kv := range bytes.Split(env, []byte{0}) {
				if string(kv) == needle {
					out = append(out, pid)
					break
				}
			}
		}
		return out
	}
	// macOS：自分と同じ利用者のプロセスは ps -E で環境変数が見える
	b, err := exec.Command("ps", "-axwwE", "-o", "pid=,command=").Output()
	if err != nil {
		return nil
	}
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 1<<20), 1<<24)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		pidStr, rest, _ := strings.Cut(line, " ")
		pid, err := strconv.Atoi(pidStr)
		if err != nil || pid == self {
			continue
		}
		for _, f := range strings.Fields(rest) {
			if f == needle {
				out = append(out, pid)
				break
			}
		}
	}
	return out
}
