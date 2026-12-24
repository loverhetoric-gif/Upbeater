package agent

import (
	"bytes"
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/loverhetoric-gif/Upbeater/runner/internal/config"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/fakehub"
	"github.com/loverhetoric-gif/Upbeater/runner/internal/hub"
)

func gitRepo(t *testing.T) (string, string) {
	dir := t.TempDir()
	envs := append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@e", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@e")
	for _, args := range [][]string{{"init", "-q"}, {"commit", "-q", "--allow-empty", "-m", "x"}} {
		cmd := exec.Command("git", args...)
		cmd.Dir, cmd.Env = dir, envs
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s", out)
		}
	}
	out, _ := exec.Command("git", "-C", dir, "rev-parse", "HEAD").Output()
	return "file://" + dir, strings.TrimSpace(string(out))
}

// 登録 → 常駐 → 受け取り → 実行 → 報告の一続き。Hub が一時的に止まっていても待って続ける
func TestRegisterAndRunOnce(t *testing.T) {
	h := fakehub.New()
	defer h.Close()
	res, err := hub.New(h.URL, "").Register(context.Background(), "GOODCODE", "test", []string{"linux"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hub.New(h.URL, "").Register(context.Background(), "BAD", "test", []string{"linux"}); err == nil {
		t.Fatal("誤った登録コードは拒否されるべき")
	}
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.json")
	if err := config.Save(cfgPath, &config.Config{HubURL: h.URL, RunnerID: res.RunnerID, Token: res.Token, Labels: res.Labels, Isolation: "dir"}); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	remote, sha := gitRepo(t)
	j := &hub.Job{}
	j.Job.ID = "job-agent"
	j.Job.TimeoutMinutes = 5
	j.Repo.CloneURL, j.Repo.SHA = remote, sha
	j.Steps = []hub.Step{{Kind: "run", Run: "echo agent-ok"}}
	j.HeartbeatIntervalMS = 200

	// 残骸：前の実行の作業場所
	work, _, _ := Paths(cfg.StateDir)
	os.MkdirAll(filepath.Join(work, "old"), 0o700)

	var logs bytes.Buffer
	a := New(cfg, "test", log.New(&logs, "", 0))
	a.PollInterval = 50 * time.Millisecond
	a.Once = true
	h.SetDown(true)
	go func() {
		time.Sleep(1500 * time.Millisecond)
		h.Enqueue(j)
		h.SetDown(false)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := a.Run(ctx); err != nil {
		t.Fatal(err)
	}
	st := h.State("job-agent")
	if st.Conclusion != "success" || !strings.Contains(h.Log("job-agent"), "agent-ok") {
		t.Fatalf("実行されていない：%+v\n%s", st, logs.String())
	}
	if _, err := os.Stat(filepath.Join(work, "old")); !os.IsNotExist(err) {
		t.Fatal("前の作業場所を片付けていない")
	}
	if !strings.Contains(logs.String(), "もう一度試します") {
		t.Fatalf("Hub の停止を待った記録がない：%s", logs.String())
	}
}

// 同じ置き場所で Runner が二重に動かない
func TestSingleInstance(t *testing.T) {
	dir := t.TempDir()
	f, err := lock(filepath.Join(dir, "runner.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := lock(filepath.Join(dir, "runner.lock")); err == nil {
		t.Fatal("二つ目の Runner は起動できないべき")
	}
}

// 空白を含む置き場所（macOS の Application Support）でも、作業場所のパスには空白を入れない
func TestWorkBaseAvoidsSpaces(t *testing.T) {
	plain := t.TempDir()
	if got := workBase(plain); got != filepath.Join(plain, "work") {
		t.Fatalf("空白の無い置き場所はそのまま使うべき：%s", got)
	}
	spaced := filepath.Join(t.TempDir(), "Application Support", "upbeater-runner")
	a, b := workBase(spaced), workBase(spaced+"2")
	if strings.ContainsAny(a, " \t") || a == b {
		t.Fatalf("空白を避け、置き場所ごとに分けるべき：%s / %s", a, b)
	}
}

// runSlots は枠 3・重い枠 1 の Runner でジョブを全部動かし、模擬 Hub とログを返す。heavy が nil のジョブは重さを送らない古い Hub の形
func runSlots(t *testing.T, heavy func(id string) *bool, ids []string) (*fakehub.Hub, string) {
	t.Helper()
	return runSlotsWith(t, 1, heavy, ids)
}

// runSlotsWith は重い枠の数を指定して runSlots と同じことをする
func runSlotsWith(t *testing.T, maxHeavy int, heavy func(id string) *bool, ids []string) (*fakehub.Hub, string) {
	t.Helper()
	h := fakehub.New()
	t.Cleanup(h.Close)
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "")
	t.Setenv("UPBEATER_RUNNER_MAX_HEAVY_JOBS", "")
	cfg := &config.Config{HubURL: h.URL, Token: h.Token, Labels: []string{"linux"}, Isolation: "dir", StateDir: t.TempDir(), MaxJobs: 3, MaxHeavyJobs: maxHeavy}
	remote, sha := gitRepo(t)
	for _, id := range ids {
		j := &hub.Job{}
		j.Job.ID = id
		j.Job.TimeoutMinutes = 5
		j.Job.Heavy = heavy(id)
		j.Repo.CloneURL, j.Repo.SHA = remote, sha
		j.Steps = []hub.Step{{Kind: "run", Run: "sleep 1 && echo done-" + id}}
		j.HeartbeatIntervalMS = 200
		h.Enqueue(j)
	}
	var logs bytes.Buffer
	a := New(cfg, "test", log.New(&logs, "", 0))
	a.PollInterval = 50 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	errc := make(chan error, 1)
	go func() { errc <- a.Run(ctx) }()
	for ctx.Err() == nil {
		all := true
		for _, id := range ids {
			if h.State(id).Conclusion == "" {
				all = false
			}
		}
		if all {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cancel()
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if st := h.State(id); st.Conclusion != "success" || !strings.Contains(h.Log(id), "done-"+id) {
			t.Fatalf("%s が成功していない：%+v\n%s", id, st, logs.String())
		}
	}
	return h, logs.String()
}

// 枠：同時に複数のジョブを動かし、重いジョブは同時に 1 件まで
func TestSlotsRunJobsInParallelWithOneHeavy(t *testing.T) {
	h, logs := runSlots(t, func(id string) *bool { v := strings.HasPrefix(id, "heavy"); return &v }, []string{"heavy-1", "heavy-2", "light-1", "light-2", "light-3"})
	_, maxRunning, maxHeavy := h.Stats()
	if maxRunning < 2 || maxRunning > 3 {
		t.Fatalf("同時に 2〜3 件動くべき：%d\n%s", maxRunning, logs)
	}
	if maxHeavy != 1 {
		t.Fatalf("重いジョブは同時に 1 件までのはず：%d", maxHeavy)
	}
	if !strings.Contains(logs, "同時に 3 件まで実行します（重いジョブは 1 件まで）") {
		t.Fatalf("枠の数をログに出していない：%s", logs)
	}
}

// 重い枠 2（max_heavy_jobs: 2）：重いジョブ 2 件が同時に動いて両方成功し、3 件目は並べない
func TestSlotsTwoHeavyJobsInParallel(t *testing.T) {
	h, logs := runSlotsWith(t, 2, func(id string) *bool { v := strings.HasPrefix(id, "heavy"); return &v }, []string{"heavy-1", "heavy-2", "heavy-3", "light-1"})
	_, _, maxHeavy := h.Stats()
	if maxHeavy != 2 {
		t.Fatalf("重いジョブは同時に 2 件動くはず：%d\n%s", maxHeavy, logs)
	}
	if !strings.Contains(logs, "同時に 3 件まで実行します（重いジョブは 2 件まで）") {
		t.Fatalf("枠の数をログに出していない：%s", logs)
	}
}

// 古い Hub（重さを送らない）とつながった時は、重いジョブを並べないよう 1 件ずつ動かす
func TestSlotsOldHubRunsOneAtATime(t *testing.T) {
	h, logs := runSlots(t, func(string) *bool { return nil }, []string{"a", "b", "c"})
	if _, maxRunning, _ := h.Stats(); maxRunning != 1 {
		t.Fatalf("重さが分からないジョブは 1 件ずつのはず：%d\n%s", maxRunning, logs)
	}
}

// 枠と重い枠が埋まっていても、Mac の入れ替えのジョブは専用の枠ですぐ動く（専用の枠は 1 件ずつ）
func TestInstallLaneDoesNotWaitForSlots(t *testing.T) {
	h := fakehub.New()
	t.Cleanup(h.Close)
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "")
	t.Setenv("UPBEATER_RUNNER_MAX_HEAVY_JOBS", "")
	cfg := &config.Config{HubURL: h.URL, Token: h.Token, Labels: []string{"macos"}, Isolation: "dir", StateDir: t.TempDir(), MaxJobs: 1, MaxHeavyJobs: 1}
	remote, sha := gitRepo(t)
	enqueue := func(id, run string) {
		j := &hub.Job{}
		j.Job.ID = id
		j.Job.TimeoutMinutes = 5
		heavy := true
		j.Job.Heavy = &heavy
		j.Repo.CloneURL, j.Repo.SHA = remote, sha
		j.Steps = []hub.Step{{Kind: "run", Run: run}}
		j.HeartbeatIntervalMS = 200
		h.Enqueue(j)
	}
	// long は install-1 と install-2 が終わるまで通常の枠を占める
	marks := t.TempDir()
	h.MacInstall["install-1"], h.MacInstall["install-2"] = true, true
	enqueue("long", "for i in $(seq 100); do [ -f "+marks+"/1 ] && [ -f "+marks+"/2 ] && exit 0; sleep 0.2; done; exit 1")
	enqueue("other", "echo other")
	enqueue("install-1", "touch "+marks+"/1")
	enqueue("install-2", "touch "+marks+"/2")
	var logs bytes.Buffer
	a := New(cfg, "test", log.New(&logs, "", 0))
	a.PollInterval = 50 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	errc := make(chan error, 1)
	go func() { errc <- a.Run(ctx) }()
	ids := []string{"long", "other", "install-1", "install-2"}
	for ctx.Err() == nil {
		done := 0
		for _, id := range ids {
			if h.State(id).Conclusion != "" {
				done++
			}
		}
		if done == len(ids) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cancel()
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if st := h.State(id); st.Conclusion != "success" {
			t.Fatalf("%s が成功していない：%+v\n%s", id, st, logs.String())
		}
	}
	if _, maxRunning, _ := h.Stats(); maxRunning != 2 {
		t.Fatalf("通常の枠 1 件と専用の枠 1 件の 2 件までのはず：%d\n%s", maxRunning, logs.String())
	}
}

// 専用の枠の種類を扱う Hub：重い入れ替えが専用の枠を使っていても、重くない物と別の重い物はすぐ動く。重い 3 件目は待つ
func TestInstallLanesByKind(t *testing.T) {
	h := fakehub.New()
	t.Cleanup(h.Close)
	h.InstallLanes = true
	for _, n := range []string{"MAX_JOBS", "MAX_HEAVY_JOBS", "MAX_LIGHT_INSTALL_JOBS", "MAX_HEAVY_INSTALL_JOBS"} {
		t.Setenv("UPBEATER_RUNNER_"+n, "")
	}
	cfg := &config.Config{HubURL: h.URL, Token: h.Token, Labels: []string{"macos"}, Isolation: "dir", StateDir: t.TempDir(), MaxJobs: 1, MaxHeavyJobs: 1}
	remote, sha := gitRepo(t)
	marks := t.TempDir()
	// 各ジョブは目印を置き、並んで動くはずのジョブの目印がそろうまで終わらない
	enqueue := func(id string, heavy bool, waitFor ...string) {
		j := &hub.Job{}
		j.Job.ID = id
		j.Job.TimeoutMinutes = 5
		j.Job.Heavy = &heavy
		j.Repo.CloneURL, j.Repo.SHA = remote, sha
		cond := "true"
		for _, w := range waitFor {
			cond += " && [ -f " + marks + "/" + w + " ]"
		}
		j.Steps = []hub.Step{{Kind: "run", Run: "touch " + marks + "/" + id + "; for i in $(seq 150); do " + cond + " && sleep 1 && exit 0; sleep 0.2; done; exit 1"}}
		j.HeartbeatIntervalMS = 200
		h.MacInstall[id] = id != "normal"
		h.Enqueue(j)
	}
	all := []string{"normal", "h1", "h2", "h3", "l1", "l2", "l3"}
	together := []string{"normal", "h1", "h2", "l1", "l2", "l3"}
	enqueue("normal", true, together...)
	enqueue("h1", true, together...)
	enqueue("h2", true, together...)
	enqueue("h3", true)
	enqueue("l1", false, together...)
	enqueue("l2", false, together...)
	enqueue("l3", false, together...)
	var logs bytes.Buffer
	a := New(cfg, "test", log.New(&logs, "", 0))
	a.PollInterval = 50 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	errc := make(chan error, 1)
	go func() { errc <- a.Run(ctx) }()
	for ctx.Err() == nil {
		done := 0
		for _, id := range all {
			if h.State(id).Conclusion != "" {
				done++
			}
		}
		if done == len(all) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	cancel()
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	for _, id := range all {
		if st := h.State(id); st.Conclusion != "success" {
			t.Fatalf("%s が成功していない：%+v\n%s", id, st, logs.String())
		}
	}
	// 通常の枠 1・重い専用 2・重くない専用 3。重い 3 件目は重ならない
	if _, maxRunning, maxHeavy := h.Stats(); maxRunning != 6 || maxHeavy != 3 {
		t.Fatalf("同時の数が違う：全体 %d・重い %d\n%s", maxRunning, maxHeavy, logs.String())
	}
	if !strings.Contains(logs.String(), "重くない物は 3 件まで・重い物は 2 件まで") {
		t.Fatalf("専用の枠の数をログに出していない：%s", logs.String())
	}
}

// 実行ファイルが入れ替わったら、実行中のジョブを終えてから Run を終える（常駐が新しい物で起こし直す）
func TestRestartsWhenBinaryReplaced(t *testing.T) {
	h := fakehub.New()
	t.Cleanup(h.Close)
	cfg := &config.Config{HubURL: h.URL, Token: h.Token, Labels: []string{"linux"}, Isolation: "dir", StateDir: t.TempDir()}
	remote, sha := gitRepo(t)
	j := &hub.Job{}
	j.Job.ID = "running"
	j.Job.TimeoutMinutes = 5
	j.Repo.CloneURL, j.Repo.SHA = remote, sha
	j.Steps = []hub.Step{{Kind: "run", Run: "sleep 2"}}
	j.HeartbeatIntervalMS = 200
	h.Enqueue(j)
	bin := filepath.Join(t.TempDir(), "upbeater-runner")
	if err := os.WriteFile(bin, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	var logs bytes.Buffer
	a := New(cfg, "test", log.New(&logs, "", 0))
	a.PollInterval = 50 * time.Millisecond
	a.Binary = bin
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	errc := make(chan error, 1)
	go func() { errc <- a.Run(ctx) }()
	for ctx.Err() == nil {
		if _, running, _ := h.Stats(); running > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := os.WriteFile(bin+".new", []byte("new one"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(bin+".new", bin); err != nil {
		t.Fatal(err)
	}
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	if ctx.Err() != nil {
		t.Fatalf("入れ替わったのに終わらない：%s", logs.String())
	}
	if st := h.State("running"); st.Conclusion != "success" {
		t.Fatalf("実行中のジョブは終えてから終わるはず：%+v\n%s", st, logs.String())
	}
}
