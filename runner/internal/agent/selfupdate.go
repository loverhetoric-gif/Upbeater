package agent

import (
	"os"
	"strconv"
	"strings"
)

// 実行ファイルの入れ替え（.upbeater/scripts/install-runner.sh）の受け側。
//   - 入れ替える側は、直前の確かめ済みの物を <実行ファイル>.previous に残し、<実行ファイル>.unconfirmed（中身は起動した回数）を作る
//   - 新しい物は、起動のたびに回数を数える。Hub からジョブを受け取りに行けたら確かめ済みとして印を消す
//   - 確かめられないまま起動が 3 回を超えたら、直前の物に戻して終わる（常駐の KeepAlive が直前の物で起こし直す）

const maxUnconfirmedStarts = 3

func unconfirmedPath(binary string) string { return binary + ".unconfirmed" }
func previousPath(binary string) string    { return binary + ".previous" }

// Guard は run の最初（設定を読むより前）に呼ぶ。直前の物に戻した時は true を返すので、呼び元はすぐ終わる。
func Guard(binary string) (bool, error) {
	mark := unconfirmedPath(binary)
	b, err := os.ReadFile(mark)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	if n < maxUnconfirmedStarts {
		return false, os.WriteFile(mark, []byte(strconv.Itoa(n+1)), 0o600)
	}
	prev, err := os.ReadFile(previousPath(binary))
	if os.IsNotExist(err) {
		// 戻す物が無いので、今の物で動き続ける
		return false, os.Remove(mark)
	}
	if err != nil {
		return false, err
	}
	// 別のファイルに写してから名前を変える（動いている実行ファイルは上書きしない）
	tmp := binary + ".restore"
	if err := os.WriteFile(tmp, prev, 0o755); err != nil {
		return false, err
	}
	if err := os.Rename(tmp, binary); err != nil {
		return false, err
	}
	return true, os.Remove(mark)
}
