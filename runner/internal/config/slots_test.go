package config

import "testing"

func TestAutoMaxJobs(t *testing.T) {
	const gb = uint64(1) << 30
	cases := []struct {
		mem   uint64
		cores int
		want  int
	}{
		{0, 8, 1},         // 分からない時は 1
		{8 * gb, 8, 1},    // 8 GB は 1
		{16 * gb, 8, 1},   // 16 GB は 1
		{24 * gb, 8, 2},   // 24 GB は 2
		{36 * gb, 12, 3},  // 36 GB・12 コアは 3
		{48 * gb, 15, 3},  // 48 GB・15 コア（コアの 1/4 で 3）
		{48 * gb, 16, 4},  // 48 GB・16 コアは 4
		{128 * gb, 32, 4}, // 上限 4
		{128 * gb, 4, 1},  // コアが少なければ 1
	}
	for _, c := range cases {
		if got := AutoMaxJobs(c.mem, c.cores); got != c.want {
			t.Errorf("AutoMaxJobs(%d GB, %d) = %d、期待 %d", c.mem/gb, c.cores, got, c.want)
		}
	}
}

func TestSlotsOverride(t *testing.T) {
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "")
	t.Setenv("UPBEATER_RUNNER_MAX_HEAVY_JOBS", "")
	c := &Config{MaxJobs: 3, MaxHeavyJobs: 5}
	if j, h := c.Slots(); j != 3 || h != 3 {
		t.Fatalf("設定の値を使い、重い枠は全体を超えないべき：%d %d", j, h)
	}
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "2")
	if j, h := c.Slots(); j != 2 || h != 2 {
		t.Fatalf("環境変数を優先するべき：%d %d", j, h)
	}
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "999")
	if j, _ := c.Slots(); j != MaxJobsLimit {
		t.Fatalf("上限 %d を超えないべき：%d", MaxJobsLimit, j)
	}
	t.Setenv("UPBEATER_RUNNER_MAX_JOBS", "")
	if j, h := (&Config{}).Slots(); j < 1 || h != 1 {
		t.Fatalf("自動では 1 枠以上・重いジョブは 1：%d %d", j, h)
	}
}

func TestInstallSlots(t *testing.T) {
	t.Setenv("UPBEATER_RUNNER_MAX_LIGHT_INSTALL_JOBS", "")
	t.Setenv("UPBEATER_RUNNER_MAX_HEAVY_INSTALL_JOBS", "")
	if l, h := (&Config{}).InstallSlots(); l != 3 || h != 2 {
		t.Fatalf("既定は重くない 3・重い 2：%d %d", l, h)
	}
	c := &Config{MaxLightInstallJobs: 1, MaxHeavyInstallJobs: 999}
	if l, h := c.InstallSlots(); l != 1 || h != MaxJobsLimit {
		t.Fatalf("設定の値を使い、上限を超えないべき：%d %d", l, h)
	}
	t.Setenv("UPBEATER_RUNNER_MAX_HEAVY_INSTALL_JOBS", "1")
	if _, h := c.InstallSlots(); h != 1 {
		t.Fatalf("環境変数を優先するべき：%d", h)
	}
}
