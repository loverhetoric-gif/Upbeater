/// Hub の list_timeline・get_run の答え（形は hub/src/timeline.ts・failure-store.ts に合わせる）。
/// 文は Hub が作る。ここでは並べるための形にするだけ
library;

import 'console_models.dart';

String _s(Object? v) => v?.toString() ?? '';
String? _os(Object? v) => v is String && v.isNotEmpty ? v : null;
int _n(Object? v) => v is num ? v.toInt() : 0;
List<T> _list<T>(Object? v, T Function(Map<String, dynamic>) from) =>
    ((v as List?) ?? const []).whereType<Map<String, dynamic>>().map(from).toList();
List<String> _strings(Object? v) => ((v as List?) ?? const []).whereType<String>().toList();

/// 何で失敗したか・今どうなっているか・前との関係・次にすること・該当のログ
class FailureInfo {
  FailureInfo.fromJson(Map<String, dynamic> j)
      : what = _s(j['what']),
        detail = _os(j['detail']),
        impact = _s(j['impact']),
        relation = _os(j['relation']),
        next = _s(j['next']),
        log = _strings(j['log']),
        jobId = _os(j['job_id']),
        others = [
          for (final o in _list(j['others'], (m) => m)) '${_s(o['job'])}：${_os(o['detail']) ?? _s(o['what'])}',
        ];
  final String what;
  final String? detail;
  final String impact;
  final String? relation;
  final String next;
  final List<String> log;
  final String? jobId;
  final List<String> others;

  /// 「何で失敗したか」の文。試験の不合格は、詳しい文が件数まで含むので 1 つにまとめる
  List<String> get cause => detail == null
      ? [what]
      : what.contains('不合格でした')
          ? [detail!]
          : [what, detail!];
}

enum ItemState { waiting, running, done, failed, cancelled }

class TimelineItem {
  TimelineItem.fromJson(Map<String, dynamic> j)
      : runId = _s(j['run_id']),
        number = _n(j['run']),
        repo = _s(j['repo']),
        app = _s(j['app']),
        kind = _os(j['kind']),
        state = ItemState.values.asNameMap()[_s(j['state'])] ?? ItemState.done,
        at = timeOf(j['at']) ?? DateTime.fromMillisecondsSinceEpoch(0),
        startedAt = timeOf(j['started_at']),
        text = _s(j['text']),
        change = _os(j['change']),
        note = _os(j['note']),
        top = j['top'] == true,
        failure = j['failure'] is Map<String, dynamic> ? FailureInfo.fromJson(j['failure'] as Map<String, dynamic>) : null,
        resolved = j['resolved'] is Map<String, dynamic> ? _os((j['resolved'] as Map<String, dynamic>)['text']) : null;
  final String runId;
  final int number;
  final String repo;
  final String app;

  /// deploy・testflight。それ以外（バックアップなど）は null
  final String? kind;
  final ItemState state;
  final DateTime at;
  final DateTime? startedAt;
  final String text;
  final String? change;
  final String? note;
  final bool top;
  final FailureInfo? failure;

  /// 後で送れている失敗の文（例「17:28 の公開で解消」）
  final String? resolved;
}

class StoppedItem {
  StoppedItem.fromJson(Map<String, dynamic> j)
      : runId = _s(j['run_id']),
        repo = _s(j['repo']),
        text = _s(j['text']),
        sub = _s(j['sub']);
  final String runId;
  final String repo;
  final String text;
  final String sub;
}

class SendFile {
  SendFile.fromJson(Map<String, dynamic> j)
      : file = _s(j['file']),
        name = _s(j['name']),
        selected = j['default'] != false,
        blocked = _os(j['blocked']);
  final String file;
  final String name;
  final bool selected;

  /// 送れない理由
  final String? blocked;
}

/// アプリの公開（または TestFlight）の今
class SendTargetInfo {
  SendTargetInfo.fromJson(Map<String, dynamic> j)
      : files = _list(j['files'], SendFile.fromJson),
        lastAt = timeOf(j['last_at']),
        unsent = _n(j['unsent']),
        changes = _strings(j['changes']),
        note = _os(j['note']);
  final List<SendFile> files;
  final DateTime? lastAt;
  final int unsent;
  final List<String> changes;
  final String? note;
}

class TimelineApp {
  TimelineApp.fromJson(Map<String, dynamic> j)
      : repo = _s(j['repo']),
        app = _s(j['app']),
        deploy = j['deploy'] is Map<String, dynamic> ? SendTargetInfo.fromJson(j['deploy'] as Map<String, dynamic>) : null,
        testflight = j['testflight'] is Map<String, dynamic> ? SendTargetInfo.fromJson(j['testflight'] as Map<String, dynamic>) : null;
  final String repo;
  final String app;
  final SendTargetInfo? deploy;
  final SendTargetInfo? testflight;

  SendTargetInfo? of(SendKind k) => k == SendKind.deploy ? deploy : testflight;
}

enum SendKind {
  deploy('公開する'),
  testflight('TestFlight へ送る');

  const SendKind(this.action);
  final String action;
}

class Timeline {
  Timeline.fromJson(Map<String, dynamic> j)
      : online = j['online'] != false,
        apps = _list(j['apps'], TimelineApp.fromJson),
        stopped = _list(j['stopped'], StoppedItem.fromJson),
        upcoming = _list(j['upcoming'], TimelineItem.fromJson),
        running = _list(j['running'], TimelineItem.fromJson),
        done = _list(j['done'], TimelineItem.fromJson),
        nextBefore = j['next_before'] is num ? (j['next_before'] as num).toInt() : null;

  /// Mac（Runner）がつながっているか
  final bool online;
  final List<TimelineApp> apps;
  final List<StoppedItem> stopped;
  final List<TimelineItem> upcoming;
  final List<TimelineItem> running;
  final List<TimelineItem> done;
  final int? nextBefore;
}

class ProgressEvent {
  ProgressEvent.fromJson(Map<String, dynamic> j)
      : at = timeOf(j['at']) ?? DateTime.fromMillisecondsSinceEpoch(0),
        text = _s(j['text']),
        failed = j['failed'] == true;
  final DateTime at;
  final String text;
  final bool failed;
}

class JobRef {
  JobRef.fromJson(Map<String, dynamic> j)
      : jobId = _s(j['job_id']),
        name = _s(j['name']);
  final String jobId;
  final String name;
}

/// 1 件の実行の経過と失敗の理由（get_run）
class RunProgress {
  RunProgress.fromJson(Map<String, dynamic> j)
      : events = _list((j['progress'] as Map?)?['events'], ProgressEvent.fromJson),
        skipped = _os((j['progress'] as Map?)?['skipped']),
        failure = j['failure'] is Map<String, dynamic> ? FailureInfo.fromJson(j['failure'] as Map<String, dynamic>) : null,
        completed = (j['run'] as Map?)?['status'] == 'completed',
        item = j['item'] is Map<String, dynamic> ? TimelineItem.fromJson(j['item'] as Map<String, dynamic>) : null,
        jobs = _list(j['jobs'], JobRef.fromJson);
  final List<ProgressEvent> events;
  final String? skipped;
  final FailureInfo? failure;
  final bool completed;

  /// 時系列と同じ行の、今の状態
  final TimelineItem? item;
  final List<JobRef> jobs;
}

String two(int n) => n.toString().padLeft(2, '0');

/// 時刻（端末の時刻帯）
String clockOf(DateTime t) => '${t.hour}:${two(t.minute)}';

/// 日付の区切り（例「今日　12月22日」）
String dayLabel(DateTime t, DateTime now) {
  final days = DateTime(now.year, now.month, now.day).difference(DateTime(t.year, t.month, t.day)).inHours / 24;
  final date = t.year == now.year ? '${t.month}月${t.day}日' : '${t.year}年${t.month}月${t.day}日';
  return switch (days.round()) { 0 => '今日　$date', 1 => '昨日　$date', _ => date };
}

/// 時刻。今日でなければ日付も付ける
String whenLabel(DateTime t, DateTime now) {
  final today = t.year == now.year && t.month == now.month && t.day == now.day;
  return today ? clockOf(t) : '${t.year == now.year ? '' : '${t.year}年'}${t.month}月${t.day}日 ${clockOf(t)}';
}

String elapsedLabel(Duration d) {
  final s = d.isNegative ? 0 : d.inSeconds;
  if (s < 60) return '$s 秒経過';
  if (s < 3600) return '${s ~/ 60} 分 ${two(s % 60)} 秒経過';
  return '${s ~/ 3600} 時間 ${s % 3600 ~/ 60} 分経過';
}
