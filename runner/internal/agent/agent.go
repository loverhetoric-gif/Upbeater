// Package agent は Runner の常駐の本体。Hub からジョブを取りに行き、枠（同時に動かす数）の範囲で並べて実行する。重いジョブは別の枠で数を絞る。
package agent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/loverhetoric-gif/Upbeater/runner/internal/config"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/hub"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/job"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/logship"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/workspace"
)

// Agent は常駐の本体。
type Agent struct {
	Config  *config.Config
	Client  *hub.Client
	Version string
	Log     *log.Logger
	// PollInterval はジョブが無い時に取りに行く間隔
	PollInterval time.Duration
	// Once なら、ジョブを 1 件実行したら終わる（試験用）
	Once bool
	// OnceIdle は Once のとき、ジョブが来ないまま終わるまでの時間（既定 3 分。起動のもとのジョブが先に取り消された時など）
	OnceIdle time.Duration
	// Binary は自分の実行ファイル。中身が入れ替わったら、実行中のジョブが無くなった時に Run を終える
	// （常駐の KeepAlive が新しい物で起こし直す）。空なら見ない
	Binary string
	// UnconfirmedTimeout は、入れ替えた直後の物がジョブを受け取りに行けないまま終わるまでの時間（既定 10 分）
	UnconfirmedTimeout time.Duration

	ws       *workspace.Manager
	modeNote string
}

// Paths は状態の置き場所。
func Paths(stateDir string) (work, spool, lock string) {
	return workBase(stateDir), filepath.Join(stateDir, "spool"), filepath.Join(stateDir, "runner.lock")
}

// workBase は作業場所の親。空白を含むパス（macOS の ~/Library/Application Support など）は、
// パスを URL として扱うツール（file:// の %20）や引用符の無いスクリプトを壊すので、空白の無い所に置く。
// 置き場所ごとに名前を分け、同じ端末の別の Runner と混ざらないようにする。
func workBase(stateDir string) string {
	w := filepath.Join(stateDir, "work")
	if !strings.ContainsAny(w, " \t") {
		return w
	}
	sum := sha256.Sum256([]byte(stateDir))
	name := "work-" + hex.EncodeToString(sum[:4])
	var bases []string
	if c, err := os.UserCacheDir(); err == nil {
		bases = append(bases, filepath.Join(c, "upbeater-runner"))
	}
	if h, err := os.UserHomeDir(); err == nil {
		bases = append(bases, filepath.Join(h, ".upbeater-runner"))
	}
	for _, b := range bases {
		if p := filepath.Join(b, name); !strings.ContainsAny(p, " \t") {
			return p
		}
	}
	return w
}

// New は Agent を作る。
func New(cfg *config.Config, version string, logger *log.Logger) *Agent {
	return &Agent{Config: cfg, Client: hub.New(cfg.HubURL, cfg.Token), Version: version, Log: logger, PollInterval: 5 * time.Second}
}

// lock は同じ置き場所で Runner が二重に動かないようにする。
func lock(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("同じ置き場所（%s）で別の Runner が動いています", filepath.Dir(path))
	}
	return f, nil
}

// Run は ctx が終わるまでジョブを取りに行って実行する。
func (a *Agent) Run(ctx context.Context) error {
	cfg := a.Config
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return err
	}
	workDir, spoolDir, lockPath := Paths(cfg.StateDir)
	lf, err := lock(lockPath)
	if err != nil {
		return err
	}
	defer lf.Close()

	mode, engine, note := workspace.Resolve(cfg.Isolation, cfg.ContainerEngine)
	image := cfg.ContainerImage
	if image == "" {
		image = config.DefaultImage
	}
	a.ws = &workspace.Manager{Base: workDir, Mode: mode, Engine: engine, Image: image, RunnerID: cfg.RunnerID}
	a.modeNote = note
	if mode == "container" {
		a.modeNote += "・イメージ " + image
	}
	a.Log.Printf("Upbeater Runner %s を起動しました（%s・ラベル %v）", a.Version, a.modeNote, cfg.Labels)

	// 前の実行の残骸を片付け、送りきれなかったログと終了の報告を送る
	if err := a.ws.Sweep(ctx); err != nil {
		a.Log.Printf("前の作業場所を片付けられません：%v", err)
	}
	if left := logship.Recover(ctx, a.Client, spoolDir); left > 0 {
		a.Log.Printf("送りきれていないログが %d 件あります（後で送ります）", left)
	}

	// 同時に動かすジョブの数（枠）。クラウド Runner（Once）は 1 件だけ
	maxJobs, maxHeavy := cfg.Slots()
	if a.Once {
		maxJobs, maxHeavy = 1, 1
	}
	a.Log.Printf("同時に %d 件まで実行します（重いジョブは %d 件まで）", maxJobs, maxHeavy)
	// Mac の入れ替え専用の枠は、常駐の macOS の Runner だけが持つ
	hasLane := !a.Once && slices.Contains(cfg.Labels, "macos")
	maxLight, maxHeavyInstall := cfg.InstallSlots()
	if hasLane {
		a.Log.Printf("このほかに、Mac の入れ替えのジョブを専用の枠で実行します（重くない物は %d 件まで・重い物は %d 件まで）", maxLight, maxHeavyInstall)
	}

	var (
		mu           sync.Mutex
		active       = map[string]bool{} // 実行中のジョブの保持用のディレクトリの名前
		running      int
		heavyRunning int
		// 重さが分からないジョブ（古い Hub）の実行中は、ほかを受け取らない（重いジョブを並べないため）
		exclusive int
		// Mac の入れ替え専用の枠で実行中の数（種類ごと。枠・重い枠の数には入れない）。
		// 空の種類は、種類を返さない古い Hub のジョブ。その実行中は専用の枠をほかに使わない
		installing = map[string]int{}
		wg         sync.WaitGroup
	)
	// ジョブが終わって枠が空いた知らせ
	freed := make(chan struct{}, 1)
	isActive := func(name string) bool {
		mu.Lock()
		defer mu.Unlock()
		return active[name]
	}

	backoff := time.Second
	lastRecover := time.Now()
	started := time.Now()
	idle := a.OnceIdle
	if idle == 0 {
		idle = 3 * time.Minute
	}
	var loaded os.FileInfo
	if a.Binary != "" && !a.Once {
		loaded, _ = os.Stat(a.Binary)
	}
	replaced := func() bool {
		if loaded == nil {
			return false
		}
		now, err := os.Stat(a.Binary)
		return err == nil && (!os.SameFile(loaded, now) || !now.ModTime().Equal(loaded.ModTime()) || now.Size() != loaded.Size())
	}
	unconfirmed := false
	if loaded != nil {
		_, err := os.Stat(unconfirmedPath(a.Binary))
		unconfirmed = err == nil
	}
	limit := a.UnconfirmedTimeout
	if limit == 0 {
		limit = 10 * time.Minute
	}
	for ctx.Err() == nil {
		mu.Lock()
		none := len(active) == 0
		mu.Unlock()
		// ジョブを受け取るのはこの繰り返しだけなので、実行中が無ければ、ここで終わってもジョブは中断しない
		if none && replaced() {
			a.Log.Printf("実行ファイルが入れ替わったので、起こし直します")
			break
		}
		if time.Since(lastRecover) > time.Minute {
			// 実行中のジョブのログには触らない
			logship.RecoverExcept(ctx, a.Client, spoolDir, isActive)
			lastRecover = time.Now()
		}
		mu.Lock()
		full := running >= maxJobs || exclusive > 0
		heavyOK := heavyRunning < maxHeavy
		var free []string
		if hasLane && exclusive == 0 && installing[""] == 0 {
			if installing[hub.InstallLight] < maxLight {
				free = append(free, hub.InstallLight)
			}
			if installing[hub.InstallHeavy] < maxHeavyInstall {
				free = append(free, hub.InstallHeavy)
			}
		}
		laneFree := len(free) > 0
		mu.Unlock()
		if full && !laneFree {
			// 枠が空くまで受け取りに行かない（問い合わせを増やさない）
			wait(ctx, freed, jitter(a.PollInterval))
			continue
		}
		cctx, cancel := context.WithTimeout(ctx, 60*time.Second)
		var (
			j          *hub.Job
			err        error
			lane       bool
			laneFailed bool
		)
		if !full {
			j, err = a.Client.ClaimSlot(cctx, cfg.Labels, heavyOK)
		}
		// 通常の枠で受け取れない（枠か重い枠が埋まっている）時は、Mac の入れ替えだけを専用の枠で受け取る
		if err == nil && j == nil && laneFree && (full || !heavyOK) {
			j, err = a.Client.ClaimInstall(cctx, cfg.Labels, free)
			lane = j != nil
			laneFailed = err != nil
		}
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				break
			}
			// 入れ替えた直後の物が受け取りに行けないままなら終わる（起こし直しを数え、直前の物に戻すため）
			mu.Lock()
			nothing := len(active) == 0
			mu.Unlock()
			if unconfirmed && nothing && !replaced() && time.Since(started) > limit {
				return fmt.Errorf("入れ替えた後、ジョブを受け取りに行けません：%w", err)
			}
			w := backoff
			if he, ok := err.(*hub.Error); ok && he.RetryAfter > 0 {
				w = he.RetryAfter
			}
			if hub.IsUnauthorized(err) {
				a.Log.Printf("Runner のトークンが無効です。登録し直してください（register）。1 分後にもう一度試します")
				w = time.Minute
			} else {
				a.Log.Printf("ジョブを受け取れません（%v）。%s 後にもう一度試します", err, w.Round(time.Second))
				backoff = min(backoff*2, time.Minute)
			}
			if full || laneFailed {
				// 専用の枠の失敗で、通常の枠が空いた時の受け取りを遅らせない
				wait(ctx, freed, w)
			} else {
				sleep(ctx, w)
			}
			continue
		}
		backoff = time.Second
		// 受け取りに行けたので、入れ替えた物は確かめ済み（自分がもう入れ替えられた後なら、次の物の印は消さない）
		if unconfirmed && !replaced() {
			unconfirmed = false
			if err := os.Remove(unconfirmedPath(a.Binary)); err != nil && !os.IsNotExist(err) {
				a.Log.Printf("入れ替えの印を消せません：%v", err)
			}
		}
		if j == nil {
			if a.Once && time.Since(started) > idle {
				a.Log.Printf("受け取るジョブがないため終わります")
				return nil
			}
			wait(ctx, freed, jitter(a.PollInterval))
			continue
		}
		heavy := j.Job.Heavy != nil && *j.Job.Heavy
		unknown := j.Job.Heavy == nil
		name := logship.SpoolName(j.Job.ID, j.Job.Attempt)
		mu.Lock()
		kind := j.Job.InstallLane
		if lane {
			installing[kind]++
		} else {
			running++
			if heavy {
				heavyRunning++
			}
			if unknown {
				exclusive++
			}
		}
		active[name] = true
		mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			a.runOne(ctx, j, spoolDir)
			mu.Lock()
			if lane {
				installing[kind]--
			} else {
				running--
				if heavy {
					heavyRunning--
				}
				if unknown {
					exclusive--
				}
			}
			delete(active, name)
			mu.Unlock()
			select {
			case freed <- struct{}{}:
			default:
			}
		}()
		if a.Once {
			wg.Wait()
			return nil
		}
		// 枠が残っていれば、待たずに次を受け取りに行く
	}
	// 停止の時は、実行中のジョブが止まるのを待つ（各ジョブは報告せずに止め、Hub が心拍の途絶として扱う）
	wg.Wait()
	return nil
}

// runOne はジョブを 1 件実行し、結果をログに書く。
func (a *Agent) runOne(ctx context.Context, j *hub.Job, spoolDir string) {
	heavy := ""
	switch {
	case j.Job.Heavy == nil:
		heavy = "・重さが分からないため、このジョブだけを動かします"
	case *j.Job.Heavy:
		heavy = "・重いジョブ"
	}
	a.Log.Printf("ジョブ %s（%s・試行 %d%s）を始めます", j.Job.ID, j.Job.JobKey, j.Job.Attempt, heavy)
	res := job.Run(ctx, job.Options{Client: a.Client, Workspaces: a.ws, SpoolDir: spoolDir, Version: a.Version, ModeNote: a.modeNote}, j)
	switch {
	case res.Stale:
		a.Log.Printf("ジョブ %s は別の実行に移ったため、報告しませんでした", j.Job.ID)
	case res.Conclusion == "":
		a.Log.Printf("ジョブ %s：Runner の停止で中断しました", j.Job.ID)
	case !res.Reported:
		a.Log.Printf("ジョブ %s：%s（Hub に届かないため、後で報告します）", j.Job.ID, res.Conclusion)
	default:
		a.Log.Printf("ジョブ %s：%s %s", j.Job.ID, res.Conclusion, res.Reason)
	}
}

// wait は d がたつか、枠が空くか、ctx が終わるまで待つ。
func wait(ctx context.Context, freed <-chan struct{}, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-freed:
	case <-t.C:
	}
}

func jitter(d time.Duration) time.Duration {
	return d + time.Duration(rand.Int64N(int64(d/2)+1))
}

func sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}
