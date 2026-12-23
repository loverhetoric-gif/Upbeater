/// 案件カードの表示を決める純粋ロジック。段の名前・状態の言い方・並び・集計をここに集め、単体テストする
library;

import 'console_models.dart';
import 'operation_labels.dart';
import 'timeline_models.dart';

/// 段の順番（Hub の list_cases と同じ）
const caseStageKeys = ['push', 'pr', 'merge', 'deploy', 'testflight'];

/// 段の名前（「公開」は完了通知の言い方に合わせる）
String caseStageLabel(String key) => switch (key) {
      'push' => 'プッシュ',
      'pr' => 'PR',
      'merge' => 'マージ',
      'deploy' => '公開',
      'testflight' => 'TestFlight',
      _ => key,
    };

/// 段の状態の言い方
String caseStateLabel(String state) => switch (state) {
      'done' => '済',
      'running' => '実行中',
      'failed' => '失敗',
      'waiting' => '待ち',
      'na' => '対象外',
      _ => state,
    };

/// 段の状態の色調（toneColor に渡す）
String caseStateTone(String state) => switch (state) {
      'done' => 'ok',
      'running' => 'busy',
      'failed' => 'error',
      _ => 'neutral',
    };

/// 段の下に出す短い補足（実行中は経過時間、済・失敗は時刻）
String caseStageCaption(CaseStage s, {DateTime? now}) {
  final n = now ?? DateTime.now();
  return switch (s.shown) {
    'running' => s.startedAt == null ? '実行中' : formatDuration(n.difference(s.startedAt!)),
    'done' => s.at == null ? '済' : whenLabel(s.at, n),
    'failed' => s.at == null ? '失敗' : '失敗 ${whenLabel(s.at, n)}',
    'na' => '対象外',
    _ => '待ち',
  };
}

/// 並べる順：実行中 → 未解消の失敗 → 待ち → 終わった物（Hub の caseRank と同じ）
int caseRank(CaseItem c) {
  if (c.isRunning) return 0;
  if (c.hasFailure) return 1;
  if (!c.finished) return 2;
  return 3;
}

/// 実行中 → 未解消の失敗 → 待ち → 終わった物、同じ中では新しい順
List<CaseItem> sortCases(Iterable<CaseItem> cases) {
  final list = cases.toList();
  list.sort((a, b) {
    final r = caseRank(a).compareTo(caseRank(b));
    if (r != 0) return r;
    return (b.updatedAt ?? DateTime(0)).compareTo(a.updatedAt ?? DateTime(0));
  });
  return list;
}

/// アプリの名前
String caseApp(CaseItem c) => c.app ?? repoDisplayName(c.repo);

/// 案件の見出し（PR の題名、無ければ枝の名前）
String caseTitle(CaseItem c) {
  final t = c.title?.trim() ?? '';
  if (t.isNotEmpty) return t;
  if (c.branch != null && c.branch!.isNotEmpty) return c.branch!;
  return c.prNumber != null ? 'PR #${c.prNumber}' : '（名前なし）';
}

/// 見出しの下の補足（PR 番号・枝・下書き・取り下げ）
String caseSubtitle(CaseItem c) {
  final parts = <String>[];
  if (c.prNumber != null) parts.add('PR #${c.prNumber}');
  if (c.branch != null && c.branch!.isNotEmpty) parts.add(c.branch!);
  if (c.draft) parts.add('下書き');
  if (c.state == 'closed') parts.add('マージせずに閉じました');
  return parts.join('・');
}

/// 上の集計（実行中・直近の失敗）。失敗のある案件は失敗に数え、実行中には数えない。履歴に移した物は数えない
({int running, int failures}) caseSummary(Iterable<CaseItem> cases) {
  var running = 0;
  var failures = 0;
  for (final c in cases) {
    if (c.archived) continue;
    if (c.hasFailure) {
      failures++;
    } else if (c.isRunning) {
      running++;
    }
  }
  return (running: running, failures: failures);
}
