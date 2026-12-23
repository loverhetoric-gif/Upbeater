/// 管理画面が使う Hub のツールの返り値のモデル。フィールドは hub/src/tools.ts の実装に合わせる。
/// 時刻はすべてミリ秒（Unix epoch ms）
library;

String _s(Object? v) => v?.toString() ?? '';
int _n(Object? v) => v is num ? v.toInt() : 0;

DateTime? timeOf(Object? v) {
  final ms = _n(v);
  return ms == 0 ? null : DateTime.fromMillisecondsSinceEpoch(ms);
}

/// 時刻の表示（例 11/25 14:03）。受け手の画面の _time と同じ形式
String formatTime(DateTime? t) {
  if (t == null) return '—';
  String two(int n) => n.toString().padLeft(2, '0');
  return '${t.month}/${t.day} ${two(t.hour)}:${two(t.minute)}';
}

List<T> _list<T>(Object? v, T Function(Map<String, dynamic>) from) =>
    ((v as List?) ?? const []).whereType<Map<String, dynamic>>().map(from).toList();

/// list_repos の1件
class RepoItem {
  RepoItem.fromJson(Map<String, dynamic> j)
      : fullName = _s(j['repo']),
        defaultBranch = _s(j['default_branch']),
        paused = j['paused'] == true,
        lastRun = j['last_run'] is Map<String, dynamic> ? LastRun.fromJson(j['last_run'] as Map<String, dynamic>) : null;
  final String fullName;
  final String defaultBranch;
  final bool paused;
  final LastRun? lastRun;
}

class LastRun {
  LastRun.fromJson(Map<String, dynamic> j)
      : number = _n(j['number']),
        workflow = _s(j['workflow']),
        status = _s(j['status']),
        conclusion = j['conclusion'] as String?,
        createdAt = timeOf(j['created_at']);
  final int number;
  final String workflow;
  final String status;
  final String? conclusion;
  final DateTime? createdAt;
}

/// list_runs の1件
class RunItem {
  RunItem.fromJson(Map<String, dynamic> j)
      : runId = _s(j['run_id']),
        repo = _s(j['repo']),
        number = _n(j['number']),
        workflow = _s(j['workflow']),
        event = _s(j['event']),
        branch = _s(j['branch']),
        status = _s(j['status']),
        conclusion = j['conclusion'] as String?,
        failure = j['failure'] as String?,
        skipped = j['skipped'] == true,
        hasKind = j.containsKey('kind'),
        kind = j['kind'] as String?,
        createdAt = timeOf(j['created_at']),
        updatedAt = timeOf(j['updated_at']);
  final String runId;
  final String repo;
  final int number;
  final String workflow;
  final String event;
  final String branch;

  /// queued / running / completed
  final String status;

  /// success / failure / cancelled / definition_error
  final String? conclusion;

  /// 公開（deploy）・TestFlight（testflight）のどちらか。hasKind が false の時は、Hub が種類を返していない
  final bool hasKind;

  /// 見送り（成功で終わったが、送っていない）
  final bool skipped;
  final String? kind;

  /// 何で失敗したか（Hub が作る 1 文）
  final String? failure;
  final DateTime? createdAt;
  final DateTime? updatedAt;

  bool get isActive => status == 'running' || status == 'queued';
  bool get isFailure => conclusion == 'failure' || conclusion == 'definition_error';

  /// 開始から最終更新までの時間（完了していれば所要時間）
  Duration? get duration {
    if (createdAt == null || updatedAt == null) return null;
    final d = updatedAt!.difference(createdAt!);
    return d.isNegative ? null : d;
  }
}

/// list_devices の1件
class DeviceItem {
  DeviceItem.fromJson(Map<String, dynamic> j)
      : id = _s(j['id']),
        name = _s(j['name']),
        os = _s(j['os']),
        lastSeenAt = timeOf(j['last_seen_at']),
        deviceKey = j['device_key'] as String?;
  final String id;
  final String name;
  final String os;
  final DateTime? lastSeenAt;
  final String? deviceKey;
}

/// get_install_status の配布できるバージョン
class ReleaseItem {
  ReleaseItem.fromJson(Map<String, dynamic> j)
      : platform = _s(j['platform']),
        seq = _n(j['seq']),
        status = _s(j['status']),
        filename = _s(j['filename']),
        createdAt = timeOf(j['created_at']);
  final String platform;
  final int seq;

  /// ready / halted
  final String status;
  final String filename;
  final DateTime? createdAt;
}

/// get_install_status の OS ごとの設定
class DistSetting {
  DistSetting.fromJson(Map<String, dynamic> j)
      : platform = _s(j['platform']),
        paused = j['paused'] == 1 || j['paused'] == true,
        pinnedSeq = j['pinned_seq'] is num ? (j['pinned_seq'] as num).toInt() : null,
        staged = j['staged'] == 1 || j['staged'] == true;
  final String platform;
  final bool paused;
  final int? pinnedSeq;
  final bool staged;
}

/// get_install_status の端末ごとの導入状況
class InstallItem {
  InstallItem.fromJson(Map<String, dynamic> j)
      : device = _s(j['device']),
        os = _s(j['os']),
        seq = _n(j['seq']),
        status = _s(j['status']),
        message = j['message'] as String?,
        updatedAt = timeOf(j['updated_at']),
        targeted = j['targeted'] == true;
  final String device;
  final String os;
  final int seq;
  final String status;
  final String? message;
  final DateTime? updatedAt;
  final bool targeted;
}

class InstallStatus {
  InstallStatus.fromJson(Map<String, dynamic> payload)
      : repo = _s(payload['repo']),
        releases = _list(payload['releases'], ReleaseItem.fromJson),
        settings = _list(payload['settings'], DistSetting.fromJson),
        devices = _list(payload['devices'], InstallItem.fromJson);
  final String repo;
  final List<ReleaseItem> releases;
  final List<DistSetting> settings;
  final List<InstallItem> devices;

  /// OS ごとの最新の ready なバージョン
  ReleaseItem? latestReady(String platform) {
    for (final r in releases) {
      if (r.platform == platform && r.status == 'ready') return r;
    }
    return null;
  }

  DistSetting? settingOf(String platform) {
    for (final s in settings) {
      if (s.platform == platform) return s;
    }
    return null;
  }
}

/// list_operations の1件
class OperationItem {
  OperationItem.fromJson(Map<String, dynamic> j)
      : id = _n(j['id']),
        repo = j['repo'] as String?,
        runId = j['run_id'] as String?,
        jobId = j['job_id'] as String?,
        kind = _s(j['kind']),
        stage = _s(j['stage']),
        status = _s(j['status']),
        reason = j['reason'] as String?,
        retryable = j['retryable'] == true,
        needsHuman = j['needs_human'] == true,
        detail = j['detail'] is Map<String, dynamic> ? j['detail'] as Map<String, dynamic> : const {},
        createdAt = timeOf(j['created_at']);
  final int id;
  final String? repo;
  final String? runId;
  final String? jobId;
  final String kind;
  final String stage;
  final String status;
  final String? reason;
  final bool retryable;
  final bool needsHuman;

  /// 詳細（ワークフロー名・バージョン・ビルド番号など。Hub が JSON で持つ）
  final Map<String, dynamic> detail;
  final DateTime? createdAt;
}

/// サーバー（Hub）からの完了通知の設定（マージ・公開・TestFlight）。設定の無いリポジトリは全部オン
class ServerNotifyState {
  const ServerNotifyState({this.deliveryConfigured = false, this.repos = const {}});

  factory ServerNotifyState.fromJson(Map<String, dynamic> j) {
    final repos = <String, RepoNotify>{};
    for (final r in (j['repos'] as List?) ?? const []) {
      if (r is Map<String, dynamic>) {
        final name = _s(r['repo']).toLowerCase();
        if (name.isNotEmpty) repos[name] = RepoNotify.fromJson(r);
      }
    }
    return ServerNotifyState(deliveryConfigured: j['delivery_configured'] == true, repos: repos);
  }

  /// サーバーから通知を送れる状態か（false の間は、アプリ自前の確認だけで通知する）
  final bool deliveryConfigured;
  final Map<String, RepoNotify> repos;

  /// 送れる状態かだけを差し替えたもの（この端末が未登録の間は false にして、アプリ自前の確認に任せる）
  ServerNotifyState withDelivery(bool configured) => ServerNotifyState(deliveryConfigured: deliveryConfigured && configured, repos: repos);

  RepoNotify of(String repo) => repos[repo.toLowerCase()] ?? const RepoNotify();
}

class RepoNotify {
  const RepoNotify({this.merge = true, this.deploy = true, this.testflight = true});
  RepoNotify.fromJson(Map<String, dynamic> j)
      : merge = j['merge'] != false,
        deploy = j['deploy'] != false,
        testflight = j['testflight'] != false;
  final bool merge;
  final bool deploy;
  final bool testflight;

  RepoNotify copyWith({bool? merge, bool? deploy, bool? testflight}) =>
      RepoNotify(merge: merge ?? this.merge, deploy: deploy ?? this.deploy, testflight: testflight ?? this.testflight);
}

/// list_cases の 1 段（push・pr・merge・deploy・testflight）
class CaseStage {
  CaseStage.fromJson(Map<String, dynamic> j)
      : key = _s(j['key']),
        state = _s(j['state']),
        startedAt = timeOf(j['started_at']),
        at = timeOf(j['at']),
        reason = j['reason'] as String?,
        runId = j['run_id'] as String?,
        queued = j['queued'] == true,
        top = j['top'] == true,
        relatedRunIds = ((j['related_run_ids'] as List?) ?? const []).whereType<String>().toList();
  const CaseStage({required this.key, required this.state, this.startedAt, this.at, this.reason, this.runId, this.queued = false, this.top = false, this.relatedRunIds = const []});

  /// push・pr・merge・deploy・testflight
  final String key;

  /// done（済）・running（実行中）・failed（失敗）・waiting（待ち）・na（対象外）
  final String state;
  final DateTime? startedAt;
  final DateTime? at;
  final String? reason;
  final String? runId;

  /// state は running だが、まだ始まっていない（順番待ち）
  final bool queued;

  /// 最優先
  final bool top;

  /// この段に当たる、ほかの実行
  final List<String> relatedRunIds;

  /// 画面に出す状態（順番待ちは「待ち」）
  String get shown => queued ? 'waiting' : state;
}

/// list_cases の 1 件（1 本の枝・1 件の PR）
class CaseItem {
  CaseItem.fromJson(Map<String, dynamic> j)
      : id = _n(j['id']),
        repo = _s(j['repo']),
        app = j['app'] as String?,
        branch = j['branch'] as String?,
        prNumber = j['pr_number'] is num ? (j['pr_number'] as num).toInt() : null,
        title = j['title'] as String?,
        state = _s(j['state']),
        draft = j['draft'] == true,
        stages = _list(j['stages'], CaseStage.fromJson),
        createdAt = timeOf(j['created_at']),
        updatedAt = timeOf(j['updated_at']),
        finished = j['finished'] == true,
        archived = j['archived'] == true;
  final int id;
  final String repo;

  /// アプリの名前（更新前の Hub は返さない）
  final String? app;
  final String? branch;
  final int? prNumber;
  final String? title;

  /// open・merged・closed
  final String state;
  final bool draft;
  final List<CaseStage> stages;
  final DateTime? createdAt;
  final DateTime? updatedAt;
  final bool finished;
  final bool archived;

  bool get hasFailure => stages.any((s) => s.state == 'failed');
  bool get isRunning => stages.any((s) => s.shown == 'running');
}

/// list_cases の答え（案件と、要対応の未解決の総数）
class CasesResult {
  CasesResult.fromJson(Map<String, dynamic> j)
      : cases = _list(j['cases'], CaseItem.fromJson),
        openAttention = _n(j['open_attention']);
  final List<CaseItem> cases;
  final int openAttention;
}
