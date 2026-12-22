/// 管理画面（コンソール）全体をつなぐ：接続設定の読み書き、Hub の MCP への呼び出し。
/// 受け手の AppService とは独立で、iOS ではこちらだけが動く。
/// 接続はコード方式：利用者が入れた一回限りのコードを引き換えて得たトークンを、
/// 端末のトークンとは別キーで、同じ SecretStore（OS の安全な保管場所）に置く
library;

import 'package:flutter/foundation.dart';

import 'core/app_icon_store.dart';
import 'core/console_models.dart';
import 'core/mcp_client.dart';
import 'core/state.dart';
import 'core/timeline_models.dart';

const _hubUrlKey = 'upbeater.console_hub_url';
const _tokenKey = 'upbeater.console_mcp_token';

class ConsoleService extends ChangeNotifier {
  ConsoleService({required this.secrets, this.defaultHubUrl = defaultConsoleHubUrl, this.clientFactory, this.redeemFn, AppIconStore? iconStore})
      : iconStore = iconStore ?? AppIconStore.instance;

  /// 各アプリのアイコンの取り寄せ役（接続の設定をここから渡す）
  final AppIconStore iconStore;

  final McpClient Function(String hubUrl, String token)? clientFactory;

  /// 接続コードの引き換え（テストで差し替える。既定は Hub へ実際に送る）
  final Future<String> Function(String hubUrl, String code)? redeemFn;

  static const defaultConsoleHubUrl = 'https://upbeater.loverhetoric.com';

  final SecretStore secrets;

  /// 受け手として登録済みの Hub があれば、その URL を初期値にするためのエンドポイント
  final String defaultHubUrl;

  String hubUrl = defaultConsoleHubUrl;
  String token = '';
  McpClient? _client;

  bool get configured => token.isNotEmpty;

  Future<void> init() async {
    hubUrl = (await secrets.read(_hubUrlKey)) ?? defaultHubUrl;
    token = (await secrets.read(_tokenKey)) ?? '';
    iconStore.configure(hubUrl: hubUrl, token: token);
    notifyListeners();
  }

  McpClient get client {
    if (!configured) throw McpException('管理の設定で接続してください');
    return _client ??= (clientFactory?.call(hubUrl, token) ?? McpClient(hubUrl: hubUrl, token: token));
  }

  /// 接続コードで接続する：引き換えて得たトークンを保存する。
  /// 引き換えに失敗したら何も保存しない（呼び出し側で文言を出す）
  Future<void> connectWithCode({required String hubUrl, required String code}) async {
    final url = normalizeHubUrl(hubUrl);
    final redeem = redeemFn ?? (u, c) => redeemConsoleCode(hubUrl: u, code: c);
    final newToken = await redeem(url, code.trim());
    await saveSettings(hubUrl: url, token: newToken);
  }

  Future<void> saveSettings({required String hubUrl, required String token}) async {
    this.hubUrl = normalizeHubUrl(hubUrl);
    this.token = token.trim();
    await secrets.write(_hubUrlKey, this.hubUrl);
    await secrets.write(_tokenKey, this.token);
    _client?.close();
    _client = null;
    iconStore.configure(hubUrl: this.hubUrl, token: this.token);
    notifyListeners();
  }

  Future<void> clearToken() async {
    token = '';
    await secrets.delete(_tokenKey);
    _client?.close();
    _client = null;
    iconStore.configure(hubUrl: hubUrl, token: '');
    notifyListeners();
  }

  static String normalizeHubUrl(String url) {
    final u = url.trim().replaceAll(RegExp(r'/+$'), '');
    return u.isEmpty ? defaultConsoleHubUrl : u;
  }

  // ── ツールの呼び出し ──

  /// 接続確認も兼ねる（返れば認証も通っている）
  Future<List<RepoItem>> fetchRepos() async {
    final r = await client.callTool('list_repos');
    return ((r['repos'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(RepoItem.fromJson).toList();
  }

  /// サーバーからの完了通知の設定（リポジトリごと。設定の無いものは全部オン）
  Future<ServerNotifyState> fetchNotifySettings() async => ServerNotifyState.fromJson(await client.callTool('get_notify_settings'));

  /// 種類（merge / deploy / testflight）を 1 つ切り替える
  Future<void> setNotifySetting(String repo, String kind, bool enabled) async {
    await client.callTool('set_notify_settings', {'repo': repo, kind: enabled});
  }

  static int get _tz => DateTime.now().timeZoneOffset.inMinutes;

  /// 案件（最初の画面のカード）。includeArchived で、終わって 1 日たった物（履歴）も返す
  Future<CasesResult> fetchCases({String? repo, bool includeArchived = false, int limit = 60}) async {
    final args = {'limit': limit, 'repo': ?repo, if (includeArchived) 'include_archived': true};
    try {
      return CasesResult.fromJson(await client.callTool('list_cases', {...args, 'tz_minutes': _tz}));
    } on McpException catch (e) {
      // 更新前の Hub は tz_minutes を知らず、断る。アプリが先に更新されてもカードを出す
      if (!e.message.contains('tz_minutes')) rethrow;
      return CasesResult.fromJson(await client.callTool('list_cases', args));
    }
  }

  /// 送るアプリの一覧と、公開・TestFlight の待ち・実行中・終わった物
  Future<Timeline> fetchTimeline({String? repo, int limit = 30}) async =>
      Timeline.fromJson(await client.callTool('list_timeline', {'limit': limit, 'tz_minutes': _tz, 'repo': ?repo}));

  /// 公開・TestFlight を main の最新で送る。答えは画面に出す文
  Future<String> send(SendKind kind, String repo, {bool top = false, List<String>? files}) async => _message(await client.callTool(
        kind == SendKind.deploy ? 'publish_now' : 'send_testflight_now',
        {'repo': repo, 'priority': top ? 'top' : 'normal', 'workflows': ?files},
      ));

  /// 待っている送信を先頭にする
  Future<String> promote(String runId) async => _message(await client.callTool('promote_run', {'run_id': runId}));

  /// 失敗した物をやり直す（公開・TestFlight は main の最新で新しく送る）
  Future<String> retry(String runId, {required bool top}) async => _message(await client.callTool('retry_run', {'run_id': runId, 'priority': top ? 'top' : 'normal'}));

  static String _message(Map<String, dynamic> r) => r['message'] as String? ?? '受け付けました';

  /// 1 件の経過と失敗の理由
  Future<RunProgress> fetchProgress(String runId) async => RunProgress.fromJson(await client.callTool('get_run', {'run_id': runId, 'tz_minutes': _tz}));

  /// この端末（iPhone・Mac）を、完了通知（APNs）を受ける端末として Hub に登録する
  Future<void> registerPushDevice({required String token, required String platform, required String environment, String bundleId = 'com.upbeater.upbeater'}) async {
    await client.callTool('register_push_device', {'token': token, 'platform': platform, 'bundle_id': bundleId, 'environment': environment});
  }

  Future<void> unregisterPushDevice(String token) async {
    await client.callTool('unregister_push_device', {'token': token});
  }

  Future<List<RunItem>> fetchRuns({int limit = 50}) async {
    final r = await client.callTool('list_runs', {'limit': limit});
    return ((r['runs'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(RunItem.fromJson).toList();
  }

  Future<String> fetchLogs(String jobId, {int lines = 500}) async {
    final r = await client.callTool('get_logs', {'job_id': jobId, 'lines': lines});
    final text = r['log'] as String? ?? '';
    return r['truncated'] == true ? '…（末尾のみ表示）\n$text' : text;
  }

  Future<void> cancel(String runId) async {
    await client.callTool('cancel', {'run_id': runId});
  }

  Future<List<DeviceItem>> fetchDevices() async {
    final r = await client.callTool('list_devices');
    return ((r['devices'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(DeviceItem.fromJson).toList();
  }

  Future<InstallStatus> fetchInstallStatus(String repo) async =>
      InstallStatus.fromJson(await client.callTool('get_install_status', {'repo': repo}));

  /// 操作の記録（履歴タブ・通知の差分検出で使う）
  Future<List<OperationItem>> fetchOperations({int limit = 100, bool needsHumanOnly = false, String? repo}) async {
    final r = await client.callTool('list_operations', {
      'limit': limit,
      if (needsHumanOnly) 'needs_human_only': true,
      'repo': ?repo,
    });
    return ((r['operations'] as List?) ?? const []).whereType<Map<String, dynamic>>().map(OperationItem.fromJson).toList();
  }

  Future<List<OperationItem>> fetchNeedsHuman({int limit = 50}) => fetchOperations(limit: limit, needsHumanOnly: true);

  /// 要対応の未解決の総数（50 件などで頭打ちにしない。Hub が数える）
  Future<int> fetchAttentionTotal() async {
    final r = await client.callTool('list_operations', {'limit': 1, 'needs_human_only': true});
    final n = r['open_total'];
    return n is num ? n.toInt() : ((r['operations'] as List?)?.length ?? 0);
  }

  /// 要対応を解決済みにして外す（消さない。Hub の reopen_operations で戻せる）
  Future<void> resolveOperation(int id, {String reason = '管理アプリで解決済みにしました'}) async {
    await client.callTool('resolve_operations', {'ids': [id], 'reason': reason});
  }
}
