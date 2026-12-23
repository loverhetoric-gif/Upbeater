package config

import (
	"bufio"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

// 枠の自動の決め方（設計書「プロジェクトごとの列と同時実行」）。
// 同じ端末で利用者のアプリ・Claude のセッション・シミュレーターも動くため控えめにする：
// 物理メモリ 12 GB ごとに 1 枠、CPU のコア数の 1/4 まで、最大 4、最少 1。重いジョブは 1 件まで。
const (
	slotMemoryGB    = 12
	slotCoresPerJob = 4
	// MaxAutoJobs は自動で決める枠の上限
	MaxAutoJobs = 4
	// MaxJobsLimit は設定で指定できる枠の上限（誤った大きな値で端末を壊さない）
	MaxJobsLimit = 16
	// DefaultMaxHeavyJobs は重いジョブの既定の同時実行数
	DefaultMaxHeavyJobs = 1
	// Mac の入れ替え専用の枠（通常の枠とは別）の既定の数：重くない入れ替えと、重い入れ替え（xcodebuild・flutter build）
	DefaultMaxLightInstallJobs = 3
	DefaultMaxHeavyInstallJobs = 2
)

// AutoMaxJobs は物理メモリ（バイト）と CPU のコア数から枠の数を決める。分からない時（0）は 1。
func AutoMaxJobs(memBytes uint64, cores int) int {
	if memBytes == 0 || cores <= 0 {
		return 1
	}
	n := int(memBytes / (slotMemoryGB << 30))
	n = min(n, cores/slotCoresPerJob, MaxAutoJobs)
	return max(n, 1)
}

// Slots は同時に動かすジョブの数と、そのうち重いジョブの数を返す。
// 優先の順：環境変数 → 設定ファイル → 自動。重いジョブの数は全体の数を超えない。
func (c *Config) Slots() (jobs, heavy int) {
	jobs = envInt("UPBEATER_RUNNER_MAX_JOBS", c.MaxJobs)
	if jobs <= 0 {
		jobs = AutoMaxJobs(MemoryBytes(), runtime.NumCPU())
	}
	jobs = min(jobs, MaxJobsLimit)
	heavy = envInt("UPBEATER_RUNNER_MAX_HEAVY_JOBS", c.MaxHeavyJobs)
	if heavy <= 0 {
		heavy = DefaultMaxHeavyJobs
	}
	return jobs, min(heavy, jobs)
}

// InstallSlots は Mac の入れ替え専用の枠の数（重くない・重い）を返す。優先の順は Slots と同じで、0 以下は既定。
func (c *Config) InstallSlots() (light, heavy int) {
	slots := func(env string, set, def int) int {
		n := envInt(env, set)
		if n <= 0 {
			n = def
		}
		return min(n, MaxJobsLimit)
	}
	return slots("UPBEATER_RUNNER_MAX_LIGHT_INSTALL_JOBS", c.MaxLightInstallJobs, DefaultMaxLightInstallJobs),
		slots("UPBEATER_RUNNER_MAX_HEAVY_INSTALL_JOBS", c.MaxHeavyInstallJobs, DefaultMaxHeavyInstallJobs)
}

func envInt(name string, def int) int {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

// MemoryBytes はこの端末の物理メモリ（分からなければ 0）。
func MemoryBytes() uint64 {
	switch runtime.GOOS {
	case "darwin":
		out, err := exec.Command("/usr/sbin/sysctl", "-n", "hw.memsize").Output()
		if err != nil {
			return 0
		}
		n, _ := strconv.ParseUint(strings.TrimSpace(string(out)), 10, 64)
		return n
	case "linux":
		f, err := os.Open("/proc/meminfo")
		if err != nil {
			return 0
		}
		defer f.Close()
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			if rest, ok := strings.CutPrefix(sc.Text(), "MemTotal:"); ok {
				if fs := strings.Fields(rest); len(fs) > 0 {
					kb, _ := strconv.ParseUint(fs[0], 10, 64)
					return kb << 10
				}
			}
		}
	}
	return 0
}
