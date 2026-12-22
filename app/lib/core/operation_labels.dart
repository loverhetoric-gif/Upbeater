/// 操作の記録と通知の文言を決める純粋ロジック
library;

import 'console_models.dart';

/// 操作の種類（kind）の日本語ラベル
String operationKindLabel(String kind) => switch (kind) {
      'auto_merge' => '自動マージ',
      'pull_request' => 'プルリクエスト',
      'manual' => '手動実行',
      'release' => '配布の用意',
      'install' => '端末へ導入',
      'run' => '実行',
      'job' => 'ジョブ',
      'push' => 'プッシュ',
      'checks' => 'チェック',
      'schedule' => '定期実行',
      'device' => '端末登録',
      'secret' => '秘密情報',
      'repo' => 'リポジトリ',
      'github' => 'GitHub',
      'commit' => 'コミット',
      'event' => 'イベント',
      'console' => '接続',
      _ => kind,
    };

/// 実行のきっかけ（event）の日本語ラベル
String runEventLabel(String event) => switch (event) {
      'push' => 'プッシュ',
      'manual' => '手動',
      'workflow_dispatch' => '手動',
      'schedule' => '定期',
      'pull_request' => 'PR',
      'repository_dispatch' => '外部から',
      _ => event,
    };

/// TestFlight 送信に関わる操作かどうか。
/// ワークフロー名（detail.workflow や実行の workflow）・理由文・detail の値に
/// testflight を含むかで判定する（区切り記号と大文字小文字は無視する）
bool isTestFlightRelated({String? workflow, String? reason, Map<String, dynamic>? detail}) {
  bool hit(Object? v) {
    if (v == null) return false;
    final normalized = v.toString().toLowerCase().replaceAll(RegExp(r'[-_\s]'), '');
    return normalized.contains('testflight');
  }

  if (hit(workflow) || hit(reason)) return true;
  if (detail != null) {
    for (final v in detail.values) {
      if (hit(v)) return true;
    }
  }
  return false;
}

/// 履歴の1行の見出し。TestFlight 関係はそれと分かる文言を最優先にする
String operationTitle(OperationItem o) {
  if (isTestFlightRelated(reason: o.reason, detail: o.detail)) return 'TestFlight へ送信';
  return operationKindLabel(o.kind);
}

/// detail から具体的な補足（ワークフロー名・通番・端末・PR 番号など）を1行にまとめる
String operationDetailLine(OperationItem o) {
  final d = o.detail;
  if (d.isEmpty) return '';
  final parts = <String>[];
  final workflow = d['workflow'];
  if (workflow is String && workflow.isNotEmpty) {
    final base = workflow.split('/').last;
    if (!isTestFlightRelated(detail: o.detail)) parts.add(base);
  }
  final platform = d['platform'];
  if (platform is String && platform.isNotEmpty) parts.add(platform);
  final seq = d['seq'];
  if (seq is num) parts.add('通番 ${seq.toInt()}');
  final device = d['device'];
  if (device is String && device.isNotEmpty) parts.add(device);
  final pr = d['pr_number'];
  if (pr is num) parts.add('PR #${pr.toInt()}');
  final build = d['build'] ?? d['build_number'];
  if (build != null) parts.add('ビルド $build');
  final version = d['version'];
  if (version != null) parts.add('バージョン $version');
  final runner = d['runner'];
  if (runner is String && runner.isNotEmpty) parts.add(runner);
  final conclusion = d['conclusion'];
  if (conclusion is String && conclusion.isNotEmpty) {
    parts.add(switch (conclusion) {
      'success' => '成功',
      'failure' => '失敗',
      'cancelled' => '取り消し',
      _ => conclusion,
    });
  }
  return parts.join('・');
}

/// リポジトリの短い名前（owner を除く）
String repoDisplayName(String? repo) {
  final r = repo?.trim() ?? '';
  if (r.isEmpty) return '—';
  final i = r.lastIndexOf('/');
  return i < 0 || i == r.length - 1 ? r : r.substring(i + 1);
}
