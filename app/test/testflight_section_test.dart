import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:upbeater/console_service.dart';
import 'package:upbeater/core/mcp_client.dart';
import 'package:upbeater/core/testflight_settings.dart';
import 'package:upbeater/ui/testflight_section.dart';

import 'package:upbeater/core/state.dart';

/// 道具の名前 → 答え（関数なら引数を受けて答えを返す）。呼ばれた引数を calls に残す
ConsoleService fake(Map<String, Object? Function(Map<String, dynamic>)> tools, List<(String, Map<String, dynamic>)> calls) {
  final s = ConsoleService(
    secrets: MemorySecretStore(),
    clientFactory: (url, token) => McpClient(
      hubUrl: url,
      token: token,
      httpClient: MockClient((req) async {
        final body = jsonDecode(req.body) as Map<String, dynamic>;
        if (body['method'] == 'initialize') {
          return http.Response(jsonEncode({'jsonrpc': '2.0', 'id': body['id'], 'result': {'protocolVersion': '2025-03-26'}}), 200, headers: {'content-type': 'application/json'});
        }
        final p = body['params'] as Map<String, dynamic>;
        final args = (p['arguments'] as Map<String, dynamic>?) ?? {};
        calls.add((p['name'] as String, args));
        final payload = tools[p['name']]!(args);
        return http.Response(jsonEncode({'jsonrpc': '2.0', 'id': body['id'], 'result': {'content': [{'type': 'text', 'text': jsonEncode(payload)}], 'structuredContent': payload, 'isError': false}}), 200,
            headers: {'content-type': 'application/json; charset=utf-8'});
      }),
    ),
  );
  s.token = 'upb_m_test';
  return s;
}

void main() {
  test('範囲の検査と文言', () {
    expect(validateWait(0, 10), isNull);
    expect(validateWait(240, 1440), isNull);
    expect(validateWait(241, 1440), contains('静けさ'));
    expect(validateWait(0, 9), contains('最長'));
    expect(validateWait(30, 20), contains('以上'));
    expect(validateWait(null, 20), contains('静けさ'));
    expect(appKey('loverhetoric-gif/WORLD-rulers.'), 'world-rulers.');
    expect(sendNowMessage({'already': true}), '送っています');
    expect(sendNowMessage({'already': false, 'same_as_last': true}), '送ります。前回と同じ版です');
    final s = TestflightSettings.fromJson({'default': {'quiet_minutes': 20, 'max_wait_minutes': 60}, 'apps': {'World-Rulers.': {'quiet_minutes': 0, 'max_wait_minutes': 30}}});
    expect(s.overrideFor('loverhetoric-gif/world-rulers.')!.quietMinutes, 0);
    expect(s.overrideFor('loverhetoric-gif/upbeater'), isNull);
  });

  testWidgets('待ち時間を保存し、範囲外は送らずに理由、今すぐ送るは状態を出す', (t) async {
    t.view.physicalSize = const Size(400, 2000);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    final calls = <(String, Map<String, dynamic>)>[];
    var sends = 0;
    final settings = {'ok': true, 'default': {'quiet_minutes': 20, 'max_wait_minutes': 60}, 'apps': <String, Object?>{}};
    final s = fake({
      'get_testflight_settings': (_) => settings,
      'set_testflight_settings': (a) => {'ok': true, 'default': a['default'] ?? settings['default'], 'apps': a['apps'] ?? {}},
      'send_testflight_now': (_) => ++sends == 1 ? {'ok': true, 'already': false, 'same_as_last': true} : {'ok': true, 'already': true},
    }, calls);
    await t.pumpWidget(MaterialApp(home: Scaffold(body: SingleChildScrollView(child: TestflightSection(service: s, repos: const ['loverhetoric-gif/WORLD-rulers.'])))));
    await t.pumpAndSettle();
    expect(find.text('全体の既定'), findsOneWidget);
    expect(find.text('全体の既定を使っています'), findsOneWidget);

    // 範囲外：Hub へ送らずに理由
    await t.enterText(find.byType(TextField).at(0), '50');
    await t.enterText(find.byType(TextField).at(1), '30');
    await t.tap(find.text('保存').first);
    await t.pumpAndSettle();
    expect(find.text('最長の待ちは静けさの待ち以上にしてください'), findsOneWidget);
    expect(calls.where((c) => c.$1 == 'set_testflight_settings'), isEmpty);

    // アプリだけの上書き（登録名は小文字）
    await t.enterText(find.byType(TextField).at(2), '10');
    await t.enterText(find.byType(TextField).at(3), '30');
    await t.tap(find.text('保存').last);
    await t.pumpAndSettle();
    final set = calls.lastWhere((c) => c.$1 == 'set_testflight_settings').$2;
    expect(set['apps'], {'world-rulers.': {'quiet_minutes': 10, 'max_wait_minutes': 30}});
    expect(find.text('このアプリだけの設定'), findsOneWidget);

    await t.tap(find.text('今すぐ TestFlight へ送る'));
    await t.pumpAndSettle();
    expect(find.text('送ります。前回と同じ版です'), findsOneWidget);
    await t.tap(find.text('今すぐ TestFlight へ送る'));
    await t.pumpAndSettle();
    expect(find.text('送っています'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
}
