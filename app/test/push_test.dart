import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:upbeater/console_service.dart';
import 'package:upbeater/core/console_models.dart';
import 'package:upbeater/core/mcp_client.dart';
import 'package:upbeater/core/notification_logic.dart';
import 'package:upbeater/core/state.dart';
import 'package:upbeater/notification_service.dart';
import 'package:upbeater/push_service.dart';

class _Sink implements NotificationSink {
  bool asked = false;
  @override
  Future<void> init() async {}
  @override
  Future<void> requestPermission() async => asked = true;
  @override
  Future<void> show({required NotifyCategory category, required int id, required String title, required String body}) async {}
}

/// 呼ばれたツールの名前と引数を記録する模擬 Hub
ConsoleService _service(List<Map<String, dynamic>> calls, {bool fail = false}) {
  final hub = MockClient((req) async {
    final body = jsonDecode(req.body) as Map<String, dynamic>;
    http.Response ok(Object p) => http.Response.bytes(utf8.encode(jsonEncode({'jsonrpc': '2.0', 'id': body['id'], 'result': p})), 200, headers: {'content-type': 'application/json'});
    if (body['method'] == 'initialize') return ok({'protocolVersion': '2025-03-26'});
    final params = body['params'] as Map<String, dynamic>;
    calls.add(params);
    final payload = fail ? {'ok': false, 'code': 'x', 'reason': '失敗'} : {'ok': true};
    return ok({'content': [{'type': 'text', 'text': jsonEncode(payload)}], 'structuredContent': payload});
  });
  final s = ConsoleService(secrets: MemorySecretStore(), clientFactory: (u, t) => McpClient(hubUrl: u, token: t, httpClient: hub));
  s.token = 'upb_m_test';
  return s;
}

MethodChannel _channel(Future<Object?> Function() handler) {
  const c = MethodChannel('upbeater/push-test');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(c, (call) => handler());
  return c;
}

RunItem _run(String repo, String workflow, String conclusion) => RunItem.fromJson({
      'run_id': '11111111-1111-1111-1111-111111111111',
      'repo': repo,
      'number': 1,
      'workflow': workflow,
      'event': 'push',
      'branch': 'main',
      'status': 'completed',
      'conclusion': conclusion,
      'created_at': 1764000000000,
      'updated_at': 1764000060000,
    });

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('端末の登録（APNs）', () {
    test('許可を求め、トークンを取り、Hub に登録する。署名の aps-environment が development なら sandbox', () async {
      final calls = <Map<String, dynamic>>[];
      final sink = _Sink();
      final s = _service(calls);
      final r = PushRegistrar(service: s, sink: sink, channel: _channel(() async => {'token': 'ABCD' * 16, 'environment': 'development'}), supported: true);
      expect(await r.isRegistered(), isFalse);
      final res = await r.register();
      expect(res.ok, isTrue);
      expect(sink.asked, isTrue);
      final args = calls.single['arguments'] as Map<String, dynamic>;
      expect(calls.single['name'], 'register_push_device');
      expect(args['token'], 'abcd' * 16);
      expect(args['environment'], 'sandbox');
      expect(args['bundle_id'], 'com.upbeater.upbeater');
      expect(await r.isRegistered(), isTrue);
    });

    test('署名の環境が分からない時は、リリースビルドなら production', () {
      final s = _service([]);
      expect(PushRegistrar(service: s, sink: _Sink(), supported: true, releaseMode: true).environmentOf(null), 'production');
      expect(PushRegistrar(service: s, sink: _Sink(), supported: true, releaseMode: false).environmentOf(''), 'sandbox');
      expect(PushRegistrar(service: s, sink: _Sink(), supported: true, releaseMode: false).environmentOf('production'), 'production');
    });

    test('対象外の端末・トークンが取れない・Hub が断った時は、失敗として返す（登録済みにしない）', () async {
      final calls = <Map<String, dynamic>>[];
      expect((await PushRegistrar(service: _service(calls), sink: _Sink(), supported: false).register()).status, PushStatus.unsupported);
      final noToken = PushRegistrar(service: _service(calls), sink: _Sink(), channel: _channel(() async => throw PlatformException(code: 'register_failed', message: 'no profile')), supported: true);
      final r1 = await noToken.register();
      expect(r1.status, PushStatus.failed);
      expect(r1.message, contains('no profile'));
      final refused = PushRegistrar(service: _service(calls, fail: true), sink: _Sink(), channel: _channel(() async => {'token': 'ab' * 32}), supported: true);
      expect((await refused.register()).ok, isFalse);
      expect(await refused.isRegistered(), isFalse);
    });

    test('通知をやめると Hub の登録を解除し、保存したトークンを消す', () async {
      final calls = <Map<String, dynamic>>[];
      final r = PushRegistrar(service: _service(calls), sink: _Sink(), channel: _channel(() async => {'token': 'ab' * 32}), supported: true);
      await r.register();
      await r.unregister();
      expect(calls.last['name'], 'unregister_push_device');
      expect(await r.isRegistered(), isFalse);
    });
  });

  group('サーバーの通知との二重防止', () {
    final runs = [_run('o/app', '.upbeater/deploy-app.yml', 'success'), _run('o/app', '.upbeater/ci.yml', 'success')];
    const wm = NotifyWatermark(initialized: true, lastRunUpdatedMs: 0, lastOperationId: 0);
    final all = {NotifyCategory.runCompleted};
    final server = ServerNotifyState.fromJson({'ok': true, 'delivery_configured': true, 'repos': []});

    List<String> titles(ServerNotifyState? s) => detectNotifications(runs: runs, operations: const [], watermark: wm, enabled: all, server: s).map((c) => c.body).toList();

    test('この端末が登録済みなら、公開の成功はサーバーに任せ、検査の成功だけ自前で通知する', () {
      expect(titles(server).length, 1);
      expect(titles(server).single, contains('ci'));
    });

    test('この端末が未登録（または Hub が送れない）なら、自前で全部通知する', () {
      expect(titles(server.withDelivery(false)).length, 2);
      expect(titles(null).length, 2);
    });

    test('そのリポジトリの公開の通知をオフにしていれば、自前でも通知しない理由は無い（サーバーは送らないため）', () {
      final off = ServerNotifyState.fromJson({
        'ok': true,
        'delivery_configured': true,
        'repos': [
          {'repo': 'o/app', 'merge': true, 'deploy': false, 'testflight': true},
        ],
      });
      expect(titles(off).length, 2);
    });

    test('Hub が返した種類を名前より先に見る。見送りは「成功」と知らせない', () {
      RunItem of(String workflow, Map<String, dynamic> more) =>
          RunItem.fromJson({'run_id': 'r', 'repo': 'o/app', 'number': 1, 'workflow': workflow, 'event': 'push', 'status': 'completed', 'conclusion': 'success', 'created_at': 1, 'updated_at': 5, ...more});
      int count(RunItem r, ServerNotifyState? s) => detectNotifications(runs: [r], operations: const [], watermark: wm, enabled: all, server: s).length;
      expect(count(of('.upbeater/local.yml', {'kind': 'deploy'}), server), 0);
      expect(count(of('.upbeater/deploy-x.yml', {'kind': null}), server), 1);
      expect(count(of('.upbeater/deploy.yml', {'kind': 'deploy', 'skipped': true}), null), 0);
      // 失敗は Hub が作った理由で知らせる
      final f = detectNotifications(runs: [of('.upbeater/ci.yml', {'kind': null, 'conclusion': 'failure', 'failure': '試験が 1 件不合格でした'})], operations: const [], watermark: wm, enabled: all, server: server);
      expect(f.single.body, '試験が 1 件不合格でした');
    });
  });
}
