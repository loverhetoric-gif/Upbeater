import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:upbeater/core/timeline_models.dart';
import 'package:upbeater/push_service.dart';
import 'package:upbeater/ui/app_badge.dart';
import 'package:upbeater/ui/case_card.dart';
import 'package:upbeater/ui/case_home.dart';
import 'package:upbeater/ui/run_view.dart';
import 'package:upbeater/ui/theme.dart';

import 'support/scene.dart';

const phone = Size(390, 844);
const mac = Size(1280, 860);

Future<void> settle(WidgetTester t) async {
  for (var i = 0; i < 8; i++) {
    await t.pump(const Duration(milliseconds: 100));
  }
}

Future<List<(String, Map<String, dynamic>)>> open(WidgetTester t, {Size size = phone, double scale = 1, ValueNotifier<String?>? opened, Map<String, dynamic> Function(Map<String, dynamic> args)? timeline, Map<String, dynamic> Function()? cards, Map<String, dynamic> Function(String name)? other}) async {
  t.view.physicalSize = size;
  t.view.devicePixelRatio = 1;
  t.platformDispatcher.textScaleFactorTestValue = scale;
  addTearDown(t.view.reset);
  addTearDown(t.platformDispatcher.clearTextScaleFactorTestValue);
  // 時計を動かしたまま終えない
  addTearDown(() => t.pumpWidget(const SizedBox()));
  final calls = <(String, Map<String, dynamic>)>[];
  await t.pumpWidget(MaterialApp(theme: buildConsoleTheme(), home: CaseHome(service: sceneService(calls, timeline: timeline, cards: cards, other: other), opened: opened)));
  await settle(t);
  return calls;
}

/// 読み取り以外に呼ばれた道具
String sent(List<(String, Map<String, dynamic>)> c) => c.where((x) => !const {'list_timeline', 'list_cases', 'get_run'}.contains(x.$1)).map((x) => '${x.$1} ${jsonEncode(x.$2)}').join('\n');

Finder card(String title) => find.ancestor(of: find.text(title), matching: find.byType(CaseCard));
Finder inCard(String title, String text) => find.descendant(of: card(title), matching: find.text(text));
Finder inSheet(String text) => find.descendant(of: find.byType(BottomSheet), matching: find.text(text));

const tall = Size(390, 2600);

void main() {
  testWidgets('アイコン付きのカードが、実行中 → 未解消の失敗 → 待ち → 終わった物の順に並ぶ', (t) async {
    await open(t, size: tall);
    final titles = ['検索を速くする', '通知を足す', '並べ替えを足す', '見出しをそろえる', '答えを直す'];
    final tops = [for (final x in titles) t.getTopLeft(card(x)).dy];
    expect(tops, [...tops]..sort());
    for (final x in titles) {
      expect(find.descendant(of: card(x), matching: find.byType(AppBadge)), findsOneWidget);
      expect(find.descendant(of: card(x), matching: find.byType(CaseMeter)), findsOneWidget);
    }
    expect(inCard('通知を足す', 'Widget Pro'), findsOneWidget);
    expect(inCard('通知を足す', 'PR #28・feat/28'), findsOneWidget);
    expect(inCard('通知を足す', '18:25'), findsOneWidget);
    // 絞り込みにもアイコン
    expect(find.descendant(of: find.byType(ChoiceChip), matching: find.byType(AppBadge)), findsNWidgets(2));
    expect(find.textContaining('分前'), findsNothing);
    // 実行中 1・未解消の失敗 2・対応待ち 2
    expect(find.text('1件'), findsOneWidget);
    expect(find.text('2件'), findsNWidgets(2));
  });

  testWidgets('失敗のカードは、メーターの下に原因の 1 文と「やり直す」「最優先」。長い説明は押した先', (t) async {
    final calls = await open(t, size: tall);
    final reason = find.descendant(of: card('通知を足す'), matching: find.textContaining(failedOnce, findRichText: true));
    final meter = t.getRect(find.descendant(of: card('通知を足す'), matching: find.byType(CaseMeter)));
    expect(t.getTopLeft(reason).dy - meter.bottom, inInclusiveRange(0, 24));
    expect(find.textContaining('公開されていません'), findsNothing);
    await t.tap(inCard('通知を足す', 'やり直す'));
    await settle(t);
    await t.tap(inCard('通知を足す', '最優先'));
    await settle(t);
    expect(sent(calls), 'retry_run {"run_id":"r11","priority":"normal"}\nretry_run {"run_id":"r11","priority":"top"}');
    // 実行の無い失敗（マージの衝突）は理由だけ
    expect(find.descendant(of: card('並べ替えを足す'), matching: find.textContaining('main と衝突', findRichText: true)), findsOneWidget);
    expect(inCard('並べ替えを足す', 'やり直す'), findsNothing);
    await t.tap(reason);
    await settle(t);
    expect(find.text('公開されていません。18:00 に公開した物が動いたままです'), findsOneWidget);
  });

  testWidgets('待ちのカードは、何の後に始まるかと「最優先にする」「取り消す」。実行中には出さない', (t) async {
    final calls = await open(t, size: tall);
    expect(find.descendant(of: card('見出しをそろえる'), matching: find.textContaining('Notes の公開が終わると始まります', findRichText: true)), findsOneWidget);
    await t.tap(find.text('最優先にする'));
    await settle(t);
    await t.tap(find.text('取り消す'));
    await settle(t);
    expect(sent(calls), 'promote_run {"run_id":"r13"}\ncancel {"run_id":"r13"}');
  });

  testWidgets('解消した失敗は「済」で、段を押すと解消した時刻が読める', (t) async {
    await open(t, size: tall);
    expect(inCard('答えを直す', 'やり直す'), findsNothing);
    await t.tap(inCard('答えを直す', '公開'));
    await settle(t);
    expect(find.text('17:17 に失敗し、18:00 の公開で解消しました'), findsOneWidget);
    expect(find.text('実行の詳細を見る'), findsOneWidget);
  });

  testWidgets('カードに出ない実行だけを「その他の実行」に出す', (t) async {
    await open(t, size: tall);
    expect(find.text('その他の実行'), findsOneWidget);
    expect(find.text('Notes を TestFlight へ送った'), findsOneWidget);
    expect(find.text('Widget Pro を公開できなかった'), findsNothing);
    expect(find.text('Widget Pro を TestFlight へ送る'), findsNothing);
  });

  testWidgets('3 回押すだけで公開を送れる。アプリの選択にアイコンが出て、結果はその場に出る', (t) async {
    final calls = await open(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    expect(find.descendant(of: find.byType(BottomSheet), matching: find.byType(AppBadge)), findsNWidgets(2));
    expect(find.textContaining('出していない変更 2 件'), findsOneWidget);
    await t.tap(inSheet('Widget Pro'));
    await settle(t);
    expect(inSheet('・通知を足す'), findsOneWidget);
    final reads = calls.where((c) => c.$1 == 'list_cases').length;
    await t.tap(find.text('順番に送る'));
    await settle(t);
    expect(sent(calls), 'publish_now {"repo":"acme/widget","priority":"normal"}');
    expect(calls.where((c) => c.$1 == 'list_cases').length, greaterThan(reads));
    expect(find.text('先頭で送ります'), findsOneWidget);
  });

  testWidgets('アプリで絞ると、そのカードだけになり、送る時のアプリの選択を省く', (t) async {
    final calls = await open(t);
    await t.tap(find.widgetWithText(ChoiceChip, 'Widget Pro'));
    await settle(t);
    expect(calls.last.$2['repo'], appRepo);
    expect(find.text('検索を速くする'), findsNothing);
    await t.tap(find.text('TestFlight へ送る'));
    await settle(t);
    await t.tap(find.text('最優先で送る'));
    await settle(t);
    expect(sent(calls), 'send_testflight_now {"repo":"acme/widget","priority":"top"}');
  });

  testWidgets('絞った後に読めたアプリが 1 つでも、「全て」に戻れる', (t) async {
    var filtered = false;
    await open(t, timeline: (args) {
      filtered = args['repo'] != null;
      return filtered ? {...scene(), 'apps': [], 'upcoming': [], 'running': [], 'done': []} : scene();
    }, cards: () => filtered ? {...cases(), 'cases': []} : cases());
    await t.tap(find.widgetWithText(ChoiceChip, 'Widget Pro'));
    await settle(t);
    await t.tap(find.widgetWithText(ChoiceChip, '全て'));
    await settle(t);
    expect(find.byType(ChoiceChip), findsNWidgets(3));
  });

  testWidgets('その他の実行：未解消の失敗は後の成功に押し出されず、同じ失敗は 1 件。1 日を過ぎた成功は出さない', (t) async {
    await open(t, size: const Size(390, 4000), timeline: (_) => {
          ...scene(),
          'done': [
            for (var i = 0; i < 10; i++) item(100 + i, 'done', at(0, 5), '成功 $i', kind: null),
            item(120, 'failed', at(0, 4), 'バックアップに失敗した', kind: null),
            item(121, 'failed', at(0, 3), 'バックアップに失敗した', kind: null),
            item(122, 'done', at(0, 5, daysAgo: 3), '古い成功', kind: null),
          ],
        });
    expect(find.text('バックアップに失敗した'), findsOneWidget);
    expect(find.textContaining(RegExp(r'^成功 \d$')), findsNWidgets(8));
    expect(t.getTopLeft(find.text('バックアップに失敗した')).dy, lessThan(t.getTopLeft(find.text('成功 0')).dy));
    expect(find.text('古い成功'), findsNothing);
  });

  testWidgets('公開の定義が複数ある時は選べる。既定の物が選ばれている', (t) async {
    final calls = await open(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    await t.tap(inSheet('Notes'));
    await settle(t);
    expect(t.widgetList<CheckboxListTile>(find.byType(CheckboxListTile)).map((c) => c.value), [true, false]);
    await t.tap(find.text('b'));
    await t.pump();
    await t.tap(find.text('最優先で送る'));
    await settle(t);
    expect(sent(calls), 'publish_now {"repo":"acme/notes","priority":"top","workflows":[".upbeater/a.yml",".upbeater/b.yml"]}');
  });

  testWidgets('絞ったアプリに定義が無ければ、ほかのアプリを並べない。送れない理由は定義が 1 つでも出す', (t) async {
    await open(t, timeline: (a) {
      final s = scene();
      ((s['apps'] as List).first as Map)['deploy'] = target(null, 0, [], files: [{'file': '.upbeater/deploy.yml', 'name': 'deploy', 'default': false, 'blocked': '入力（target）が必要なため、ここからは送れません'}]);
      return s;
    });
    await t.tap(find.widgetWithText(ChoiceChip, 'Notes'));
    await settle(t);
    await t.tap(find.text('TestFlight へ送る'));
    await settle(t);
    expect(find.text('このアプリには TestFlight の定義がありません'), findsOneWidget);
    expect(inSheet('Widget Pro'), findsNothing);
    await t.tap(find.byTooltip('閉じる'));
    await settle(t);
    await t.tap(find.widgetWithText(ChoiceChip, 'Widget Pro'));
    await settle(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    expect(find.text('入力（target）が必要なため、ここからは送れません'), findsOneWidget);
  });

  testWidgets('経過：アイコン・行わなかった手順・該当のログ・全文が読める', (t) async {
    await open(t, size: tall);
    await t.tap(inCard('通知を足す', '公開'));
    await settle(t);
    await t.tap(find.text('実行の詳細を見る'));
    await settle(t);
    expect(find.descendant(of: find.byType(RunScreen), matching: find.byType(AppBadge)), findsOneWidget);
    expect(find.text('試験が不合格'), findsOneWidget);
    expect(find.text('「公開」など 11 の手順は行っていません'), findsOneWidget);
    expect(find.textContaining('AssertionError'), findsOneWidget);
    await t.tap(find.text('ログの全文を見る'));
    await settle(t);
    expect(find.textContaining('2 行目'), findsOneWidget);
  });

  testWidgets('経過：送らずに終わった実行は「見送り」と出し、「成功」と書かない', (t) async {
    await open(t, opened: ValueNotifier('r50'), other: (name) => {'ok': true, 'run': {'repo': appRepo, 'workflow': '.upbeater/testflight.yml', 'status': 'completed', 'conclusion': 'success', 'skipped': true}, 'jobs': []});
    expect(find.text('見送り'), findsOneWidget);
    expect(find.text('成功'), findsNothing);
  });

  testWidgets('通知を押すと、その実行の経過を開く', (t) async {
    final opened = ValueNotifier<String?>(null);
    await open(t, opened: opened);
    opened.value = 'r11';
    await settle(t);
    expect(find.text('試験が不合格'), findsOneWidget);
    expect(opened.value, isNull);
  });

  testWidgets('閉じた状態から通知で開いても、題名と操作が出て、やり直せる', (t) async {
    final calls = await open(t, opened: ValueNotifier('r99'));
    expect(find.text('経過'), findsWidgets);
    expect(find.text('Widget Pro を公開できなかった'), findsOneWidget);
    await t.tap(find.text('最優先'));
    await settle(t);
    expect(sent(calls), 'retry_run {"run_id":"r11","priority":"top"}');
    expect(find.byType(RunScreen), findsNothing);
  });

  testWidgets('待ちを開いている間に始まったら、題名と操作も今の状態に変わる', (t) async {
    await open(t, opened: ValueNotifier('r13'), other: (name) => name == 'get_run' ? {'ok': true, 'run': {'status': 'running'}, 'jobs': [], 'item': item(13, 'running', at(18, 29), 'Widget Pro を TestFlight へ送っている')} : {'ok': true});
    expect(find.text('Widget Pro を TestFlight へ送っている'), findsOneWidget);
    expect(find.descendant(of: find.byType(RunScreen), matching: find.text('取り消す')), findsNothing);
  });

  testWidgets('動いている間は 10 秒おきに読み直す。更新前の Hub（足した項目が無い）でも並ぶ', (t) async {
    final calls = await open(t, cards: () {
      final c = cases();
      for (final x in c['cases'] as List) {
        (x as Map).remove('app');
        for (final s in x['stages'] as List) {
          (s as Map)..remove('queued')..remove('related_run_ids');
        }
      }
      return c;
    });
    expect(find.byType(CaseCard), findsWidgets);
    final n = calls.where((c) => c.$1 == 'list_cases').length;
    await t.pump(const Duration(seconds: 11));
    await settle(t);
    expect(calls.where((c) => c.$1 == 'list_cases').length, n + 1);
    expect(t.takeException(), isNull);
  });

  test('更新前の Hub が tz_minutes を断っても、案件を読める', () async {
    final calls = <(String, Map<String, dynamic>)>[];
    final r = await sceneService(calls, oldHub: true).fetchCases();
    expect(r.cases, isNotEmpty);
    expect(calls.map((c) => c.$2.containsKey('tz_minutes')), [true, false]);
  });

  testWidgets('右上から履歴と設定、設定から要対応・配布を開いて戻れる', (t) async {
    await open(t, size: tall);
    for (final (tip, title) in [('履歴', '履歴'), ('設定', '設定')]) {
      await t.tap(find.byTooltip(tip));
      await settle(t);
      expect(find.widgetWithText(AppBar, title), findsOneWidget);
      if (tip == '設定') {
        expect(find.textContaining('待ち時間'), findsNothing);
        for (final x in ['要対応', '配布']) {
          await t.tap(find.widgetWithText(ListTile, x));
          await settle(t);
          expect(find.widgetWithText(AppBar, x), findsOneWidget);
          await t.tap(find.byType(BackButton));
          await settle(t);
        }
      }
      await t.tap(find.byType(BackButton));
      await settle(t);
    }
    await t.tap(find.text('対応待ち'));
    await settle(t);
    expect(find.widgetWithText(AppBar, '要対応'), findsOneWidget);
    expect(t.takeException(), isNull);
  });

  test('通知の番号は OS から 1 回だけ受け取る', () async {
    TestWidgetsFlutterBinding.ensureInitialized();
    const c = MethodChannel('upbeater/push_opened-test');
    String? held = 'r11';
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(c, (call) async {
      final v = held;
      held = null;
      return v;
    });
    final opened = ValueNotifier<String?>(null);
    final p = PushOpened(opened, channel: c);
    await p.start();
    expect(opened.value, 'r11');
    opened.value = null;
    await p.take();
    expect(opened.value, isNull);
  });

  test('時刻は「20:18」の形。今日でなければ日付を付ける', () {
    final now = DateTime(2026, 12, 22, 18, 30);
    expect(whenLabel(DateTime(2026, 12, 22, 9, 5), now), '9:05');
    expect(whenLabel(DateTime(2026, 12, 21, 20, 18), now), '12/21 20:18');
    expect(whenLabel(DateTime(2025, 12, 21, 20, 18), now), '2025/12/21 20:18');
  });

  for (final (name, size) in [('iPhone', phone), ('iPhone 横', const Size(844, 390)), ('iPad', const Size(820, 1180)), ('Mac', mac), ('狭い', const Size(320, 568))]) {
    testWidgets('崩れない・送る操作が画面に出ている（$name・文字 2 倍まで）', (t) async {
      for (final scale in [1.0, 2.0]) {
        await open(t, size: size, scale: scale);
        expect(t.takeException(), isNull);
        await t.drag(find.byType(ListView).first, const Offset(0, -600));
        await settle(t);
        expect(t.takeException(), isNull);
        await t.tap(find.text('公開する'));
        await settle(t);
        await t.tap(inSheet('Widget Pro'));
        await settle(t);
        expect(t.takeException(), isNull);
        await t.pumpWidget(const SizedBox());
        await open(t, size: size, scale: scale, opened: ValueNotifier('r11'));
        expect(find.byType(RunScreen), findsOneWidget);
        expect(t.takeException(), isNull);
        await t.pumpWidget(const SizedBox());
      }
    });
  }
}
