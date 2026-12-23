// 案件カード（5 段のメーター）・履歴の「終わった案件」・要対応の「解決済みにする」の試験
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:upbeater/console_service.dart';
import 'package:upbeater/core/case_logic.dart';
import 'package:upbeater/core/console_models.dart';
import 'package:upbeater/core/mcp_client.dart';
import 'package:upbeater/core/state.dart';
import 'package:upbeater/ui/case_card.dart';
import 'package:upbeater/ui/case_home.dart';
import 'package:upbeater/ui/console_attention_screen.dart';
import 'package:upbeater/ui/console_history_screen.dart';
import 'package:upbeater/ui/theme.dart';

http.Response _json(Object? payload) => http.Response.bytes(utf8.encode(jsonEncode(payload)), 200, headers: {'content-type': 'application/json; charset=utf-8'});

/// 呼ばれたツールと引数を残す模擬 Hub
ConsoleService serviceWith(Map<String, Object?> tools, {List<(String, Map<String, dynamic>)>? calls}) {
  final s = ConsoleService(
    secrets: MemorySecretStore(),
    clientFactory: (url, token) => McpClient(
      hubUrl: url,
      token: token,
      httpClient: MockClient((req) async {
        final body = jsonDecode(req.body) as Map<String, dynamic>;
        if (body['method'] == 'initialize') return _json({'jsonrpc': '2.0', 'id': body['id'], 'result': {'protocolVersion': '2025-03-26'}});
        final params = body['params'] as Map<String, dynamic>;
        calls?.add((params['name'] as String, (params['arguments'] as Map?)?.cast<String, dynamic>() ?? {}));
        final payload = tools[params['name']];
        if (payload == null) return _json({'jsonrpc': '2.0', 'id': body['id'], 'error': {'code': -32601, 'message': 'no tool'}});
        return _json({'jsonrpc': '2.0', 'id': body['id'], 'result': {'content': [{'type': 'text', 'text': jsonEncode(payload)}], 'structuredContent': payload, 'isError': false}});
      }),
    ),
  );
  s.token = 'upb_m_test';
  return s;
}

final _now = DateTime.now().millisecondsSinceEpoch;

Map<String, dynamic> caseJson({
  required int id,
  String repo = 'loverhetoric-gif/Upbeater',
  String? title,
  int? pr,
  String? branch,
  String state = 'open',
  bool finished = false,
  bool archived = false,
  int updatedAgoMs = 60000,
  Map<String, String> stages = const {},
}) {
  return {
    'id': id,
    'repo': repo,
    'branch': branch,
    'pr_number': pr,
    'title': title,
    'state': state,
    'draft': false,
    'created_at': _now - 3600000,
    'updated_at': _now - updatedAgoMs,
    'finished': finished,
    'archived': archived,
    'stages': [
      for (final k in caseStageKeys)
        {
          'key': k,
          'state': stages[k] ?? 'waiting',
          if ((stages[k] ?? '') == 'running') 'started_at': _now - 125000,
          if ((stages[k] ?? '') == 'done') 'at': _now - 600000,
          if ((stages[k] ?? '') == 'failed') 'reason': '「$k」が失敗しました',
        },
    ],
  };
}

CaseItem item(Map<String, dynamic> j) => CaseItem.fromJson(j);

void main() {
  group('案件の表示ロジック', () {
    test('段の名前は「公開」に統一し、状態の言い方・色調を決める', () {
      expect(caseStageKeys.map(caseStageLabel).toList(), ['プッシュ', 'PR', 'マージ', '公開', 'TestFlight']);
      expect(['done', 'running', 'failed', 'waiting', 'na'].map(caseStateLabel).toList(), ['済', '実行中', '失敗', '待ち', '対象外']);
      expect(caseStateTone('done'), 'ok');
      expect(caseStateTone('running'), 'busy');
      expect(caseStateTone('failed'), 'error');
      expect(caseStateTone('na'), 'neutral');
    });

    test('実行中は経過時間、済・失敗は「20:18」の形の時刻を出す', () {
      final now = DateTime(2026, 12, 4, 12);
      expect(caseStageCaption(CaseStage(key: 'pr', state: 'running', startedAt: now.subtract(const Duration(minutes: 3, seconds: 12))), now: now), '3分12秒');
      expect(caseStageCaption(CaseStage(key: 'merge', state: 'done', at: now.subtract(const Duration(minutes: 5))), now: now), '11:55');
      expect(caseStageCaption(CaseStage(key: 'merge', state: 'done', at: DateTime(2026, 12, 3, 20, 18)), now: now), '12/3 20:18');
      expect(caseStageCaption(CaseStage(key: 'deploy', state: 'failed', at: DateTime(2026, 12, 4, 9, 5)), now: now), '失敗 9:05');
      expect(caseStageCaption(CaseStage(key: 'deploy', state: 'running', queued: true, startedAt: now), now: now), '待ち');
      expect(caseStageCaption(const CaseStage(key: 'deploy', state: 'na'), now: now), '対象外');
      expect(caseStageCaption(const CaseStage(key: 'deploy', state: 'waiting'), now: now), '待ち');
    });

    test('並び：実行中 → 未解消の失敗 → 待ち → 終わった物、同じ中では新しい順', () {
      final list = sortCases([
        item(caseJson(id: 1, finished: true, stages: {for (final k in caseStageKeys) k: 'done'})),
        item(caseJson(id: 2, stages: {'push': 'done', 'pr': 'running'})),
        item(caseJson(id: 3, stages: {'push': 'done'}, updatedAgoMs: 1000)),
        item(caseJson(id: 4, stages: {'push': 'done', 'pr': 'failed'})),
        item(caseJson(id: 5, stages: {'push': 'done'}, updatedAgoMs: 99999)),
      ]);
      expect(list.map((c) => c.id).toList(), [2, 4, 3, 5, 1]);
    });

    test('集計：失敗のある案件は失敗に、実行中は実行中に数え、履歴に移した物は数えない', () {
      final sum = caseSummary([
        item(caseJson(id: 1, stages: {'pr': 'running'})),
        item(caseJson(id: 2, stages: {'pr': 'running', 'merge': 'failed'})),
        item(caseJson(id: 3, stages: {'deploy': 'failed'}, archived: true)),
        item(caseJson(id: 4)),
      ]);
      expect(sum.running, 1);
      expect(sum.failures, 1);
    });

    test('見出し：題名が無ければ枝の名前、補足に PR 番号と枝', () {
      final c = item(caseJson(id: 1, pr: 7, branch: 'feat/x'));
      expect(caseTitle(c), 'feat/x');
      expect(caseSubtitle(c), 'PR #7・feat/x');
      expect(caseTitle(item(caseJson(id: 2, title: '題', pr: 7))), '題');
    });

    test('列の数：スマホ 1 列・タブレット 2 列・広い Mac 3 列', () {
      expect(CaseGrid.columnsFor(390), 1);
      expect(CaseGrid.columnsFor(1024), 2);
      expect(CaseGrid.columnsFor(1600), 3);
    });
  });

  final cases = {
    'ok': true,
    'open_attention': 2,
    'cases': [
      caseJson(id: 1, title: '実行中の案件', pr: 3, branch: 'feat/run', stages: {'push': 'done', 'pr': 'running'}),
      caseJson(id: 2, title: '失敗した案件', pr: 4, branch: 'feat/fail', state: 'merged', stages: {'push': 'done', 'pr': 'done', 'merge': 'done', 'deploy': 'failed', 'testflight': 'na'}),
      caseJson(id: 3, title: '昨日終わった案件', pr: 5, state: 'merged', finished: true, archived: true, updatedAgoMs: 2 * 86400000, stages: {for (final k in caseStageKeys) k: 'done'}),
    ],
  };

  for (final (name, size) in [('スマホ', const Size(390, 844)), ('タブレット', const Size(1024, 1366)), ('Mac', const Size(1600, 1000))]) {
    testWidgets('最初の画面（$name）：進行中の案件だけを実行中から並べ、はみ出さない', (t) async {
      t.view.physicalSize = size;
      t.view.devicePixelRatio = 1;
      addTearDown(t.view.reset);
      final s = serviceWith({'list_cases': cases, 'list_timeline': {'ok': true}});
      await t.pumpWidget(MaterialApp(theme: buildConsoleTheme(), home: CaseHome(service: s)));
      addTearDown(() => t.pumpWidget(const SizedBox()));
      await t.pumpAndSettle();
      expect(find.byType(CaseCard), findsNWidgets(2));
      expect(find.text('昨日終わった案件'), findsNothing);
      // 実行中の案件が先
      final (running, failed) = (t.getTopLeft(find.text('実行中の案件')), t.getTopLeft(find.text('失敗した案件')));
      expect(name == 'スマホ' ? running.dy < failed.dy : running.dx < failed.dx, isTrue);
      // 実行中の段は経過時間（2分5秒前後）
      expect(find.textContaining('2分'), findsWidgets);
      expect(t.takeException(), isNull);
    });
  }

  testWidgets('段の丸：5 種類の状態をすべて描ける', (t) async {
    await t.pumpWidget(MaterialApp(
      theme: buildConsoleTheme(),
      home: Scaffold(
        body: CaseMeter(stages: [
          for (final (k, st) in [('push', 'done'), ('pr', 'running'), ('merge', 'failed'), ('deploy', 'waiting'), ('testflight', 'na')]) CaseStage(key: k, state: st, startedAt: DateTime.now()),
        ]),
      ),
    ));
    await t.pumpAndSettle();
    expect(find.byWidgetPredicate((w) => w is CustomPaint && w.painter is StageDotPainter), findsNWidgets(5));
    expect(find.bySemanticsLabel('TestFlight 対象外'), findsOneWidget);
    expect(t.takeException(), isNull);
  });

  testWidgets('履歴：終わって 1 日たった案件が「終わった案件」に出る', (t) async {
    t.view.physicalSize = const Size(390, 1400);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    final s = serviceWith({'list_cases': cases, 'list_operations': {'ok': true, 'operations': []}});
    await t.pumpWidget(MaterialApp(theme: buildConsoleTheme(), home: Scaffold(body: ConsoleHistoryScreen(service: s))));
    await t.pumpAndSettle();
    expect(find.text('終わった案件'), findsOneWidget);
    expect(find.text('昨日終わった案件'), findsOneWidget);
    expect(find.text('実行中の案件'), findsNothing);
    expect(t.takeException(), isNull);
  });

  testWidgets('要対応：未解決の総数を出し、「解決済みにする」で外せる', (t) async {
    t.view.physicalSize = const Size(390, 1200);
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    final calls = <(String, Map<String, dynamic>)>[];
    final s = serviceWith({
      'list_operations': {
        'ok': true,
        'open_total': 1,
        'operations': [
          {'id': 42, 'repo': 'loverhetoric-gif/Upbeater', 'kind': 'github', 'stage': 'merge_pr', 'status': 'failed', 'reason': 'PR #9 は main と衝突しています', 'needs_human': true, 'detail': {'pr_number': 9, 'count': 3}, 'created_at': _now},
        ],
      },
      'resolve_operations': {'ok': true, 'matched': 1, 'resolved': 1, 'open_total': 0},
    }, calls: calls);
    await t.pumpWidget(MaterialApp(theme: buildConsoleTheme(), home: Scaffold(body: ConsoleAttentionScreen(service: s))));
    await t.pumpAndSettle();
    expect(find.text('未解決 1 件'), findsOneWidget);
    expect(find.textContaining('3 回'), findsOneWidget);
    await t.tap(find.text('解決済みにする'));
    await t.pumpAndSettle();
    await t.tap(find.widgetWithText(FilledButton, '解決済みにする'));
    await t.pumpAndSettle();
    final resolve = calls.where((c) => c.$1 == 'resolve_operations').single;
    expect(resolve.$2['ids'], [42]);
    expect(find.text('人の判断が要るものはありません'), findsOneWidget);
    expect(t.takeException(), isNull);
  });
}
