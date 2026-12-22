import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:upbeater/core/timeline_models.dart';
import 'package:upbeater/push_service.dart';
import 'package:upbeater/ui/console_common.dart';
import 'package:upbeater/ui/run_view.dart';
import 'package:upbeater/ui/theme.dart';
import 'package:upbeater/ui/timeline_screen.dart';

import 'support/scene.dart';

const phone = Size(390, 844);
const mac = Size(1280, 860);

Future<void> settle(WidgetTester t) async {
  for (var i = 0; i < 8; i++) {
    await t.pump(const Duration(milliseconds: 100));
  }
}

Future<List<(String, Map<String, dynamic>)>> open(WidgetTester t, {Size size = phone, Brightness b = Brightness.light, double scale = 1, ValueNotifier<String?>? opened, Map<String, dynamic> Function(Map<String, dynamic> args)? timeline, Map<String, dynamic> Function(String name)? other}) async {
  t.view.physicalSize = size;
  t.view.devicePixelRatio = 1;
  t.platformDispatcher.textScaleFactorTestValue = scale;
  addTearDown(t.view.reset);
  addTearDown(t.platformDispatcher.clearTextScaleFactorTestValue);
  // 時計を動かしたまま終えない
  addTearDown(() => t.pumpWidget(const SizedBox()));
  final calls = <(String, Map<String, dynamic>)>[];
  await t.pumpWidget(MaterialApp(theme: buildTheme(b), home: TimelineScreen(service: sceneService(calls, timeline: timeline, other: other), opened: opened)));
  await settle(t);
  return calls;
}

double top(WidgetTester t, Pattern text) => t.getTopLeft(find.textContaining(text).first).dy;

/// 読み取り以外に呼ばれた道具
String sent(List<(String, Map<String, dynamic>)> c) => c.where((x) => x.$1 != 'list_timeline' && x.$1 != 'get_run').map((x) => '${x.$1} ${jsonEncode(x.$2)}').join('\n');

void main() {
  testWidgets('何も押さずに、いつから・何が・なぜ止まっているかと、17:17 の失敗が解消済みと読める', (t) async {
    await open(t, size: const Size(390, 2400));
    expect(find.text('Widget Pro の公開が 18:00 から止まっています'), findsOneWidget);
    expect(find.text('同じ試験が 2 回続けて不合格。変更 2 件がまだ出ていません'), findsOneWidget);
    expect(find.text('$failedTest（4000 件中 1 件）'), findsOneWidget);
    expect(find.text('公開されていません。18:00 に公開した物が動いたままです'), findsNWidgets(2));
    expect(find.text('18:11 にも同じ失敗（2 回続けて）'), findsOneWidget);
    expect(find.textContaining('#29'), findsNWidgets(2));
    // 解消した失敗は畳む
    expect(find.text('17:28 の公開で解消'), findsOneWidget);
    expect(find.textContaining('1 件が終わらなくても'), findsNothing);
    // 時刻の順：これから → いま → 終わった事（新しい順）
    expect(top(t, RegExp('^これから')), lessThan(top(t, RegExp(r'^いま$'))));
    expect(top(t, RegExp(r'^いま$')), lessThan(top(t, RegExp('^今日'))));
    expect(t.getTopLeft(find.text('18:25')).dy, lessThan(t.getTopLeft(find.text('18:11')).dy));
    expect(t.getTopLeft(find.text('17:17')).dy, lessThan(top(t, RegExp('^昨日'))));
    // 状態の一言だけの表示をしない
    for (final w in ['成功', '失敗', '済', '実行中', '待ち']) {
      expect(find.text(w), findsNothing);
    }
    expect(find.textContaining('分前'), findsNothing);
  });

  testWidgets('カード・状態のバッジ・タブが無い（最初の画面・経過・送る操作・設定）', (t) async {
    void none() {
      for (final type in [Card, Chip, ChoiceChip, NavigationBar, BottomNavigationBar, TabBar, Badge]) {
        expect(find.byType(type), findsNothing, reason: '$type');
      }
      // 角の丸い箱・四辺の枠で囲んだ物が無い（点は丸）
      for (final d in t.widgetList<DecoratedBox>(find.byType(DecoratedBox)).map((w) => w.decoration).whereType<BoxDecoration>()) {
        final b = d.border;
        if (b is Border) expect(b.top.style == BorderStyle.solid && b.bottom.style == BorderStyle.solid && b.top.width > 0 && b.bottom.width > 0, isFalse);
        expect(d.borderRadius, isNull);
      }
    }

    await open(t);
    none();
    await t.tap(find.text('公開する'));
    await settle(t);
    none();
    await t.tap(find.byTooltip('閉じる'));
    await settle(t);
    await t.tap(find.byTooltip('設定'));
    await settle(t);
    expect(find.text('Hub への接続'), findsOneWidget);
    for (final w in ['待ち時間', 'まとめ']) {
      expect(find.textContaining(w), findsNothing);
    }
    none();
  });

  testWidgets('3 回押すだけで公開を送れる。結果はその場に出る', (t) async {
    final calls = await open(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    expect(find.textContaining('出していない変更 2 件'), findsOneWidget);
    await t.tap(find.descendant(of: find.byType(LinkLine), matching: find.text('Widget Pro')));
    await settle(t);
    expect(find.text('通知を足す'), findsWidgets);
    final reads = calls.where((c) => c.$1 == 'list_timeline').length;
    await t.tap(find.text('順番に送る'));
    await settle(t);
    expect(sent(calls), 'publish_now {"repo":"acme/widget","priority":"normal"}');
    expect(calls.where((c) => c.$1 == 'list_timeline').length, greaterThan(reads));
    expect(find.text('先頭で送ります'), findsOneWidget);
  });

  testWidgets('アプリで絞ると、その時系列だけになり、送る時のアプリの選択を省く', (t) async {
    final calls = await open(t);
    await t.tap(find.text('Widget Pro').first);
    await settle(t);
    expect(calls.last.$2['repo'], appRepo);
    expect(find.text('Notes を公開している'), findsNothing);
    await t.tap(find.text('TestFlight へ送る'));
    await settle(t);
    await t.tap(find.text('最優先で送る'));
    await settle(t);
    expect(sent(calls), 'send_testflight_now {"repo":"acme/widget","priority":"top"}');
  });

  testWidgets('公開の定義が複数ある時は選べる。既定の物が選ばれている', (t) async {
    final calls = await open(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    await t.tap(find.descendant(of: find.byType(LinkLine), matching: find.text('Notes')));
    await settle(t);
    expect(t.widgetList<CheckboxListTile>(find.byType(CheckboxListTile)).map((c) => c.value), [true, false]);
    await t.tap(find.text('b'));
    await t.pump();
    await t.tap(find.text('最優先で送る'));
    await settle(t);
    expect(sent(calls), 'publish_now {"repo":"acme/notes","priority":"top","workflows":[".upbeater/a.yml",".upbeater/b.yml"]}');
  });

  testWidgets('待ちの行は最優先にする・取り消す、失敗の行は最優先でやり直す', (t) async {
    final calls = await open(t, size: const Size(390, 2400));
    await t.tap(find.text('最優先にする'));
    await settle(t);
    await t.tap(find.text('取り消す'));
    await settle(t);
    // 解消した失敗には出さない
    expect(find.text('最優先でやり直す'), findsNWidgets(2));
    await t.tap(find.text('最優先でやり直す').first);
    await settle(t);
    expect(sent(calls), 'promote_run {"run_id":"r13"}\ncancel {"run_id":"r13"}\nretry_run {"run_id":"r11"}');
  });

  testWidgets('行を押すと、経過・行わなかった手順・該当のログ・全文が読める', (t) async {
    await open(t, size: const Size(390, 2400));
    await t.ensureVisible(find.text('Widget Pro を公開できなかった').first);
    await t.pump();
    await t.tap(find.text('Widget Pro を公開できなかった').first);
    await settle(t);
    expect(find.text('試験が不合格'), findsOneWidget);
    expect(find.text('「公開」など 11 の手順は行っていません'), findsOneWidget);
    expect(find.textContaining('AssertionError'), findsOneWidget);
    await t.ensureVisible(find.text('ログの全文を見る'));
    await t.tap(find.text('ログの全文を見る'));
    await settle(t);
    expect(find.textContaining('2 行目'), findsOneWidget);
  });

  testWidgets('広い画面では、左に時系列を残したまま右に経過を出す。止まっている文からも移れる', (t) async {
    await open(t, size: mac);
    expect(find.text('行を選ぶと、経過とログをここに出します'), findsOneWidget);
    await t.tap(find.text('Widget Pro の公開が 18:00 から止まっています'));
    await settle(t);
    expect(find.byType(RunView), findsOneWidget);
    expect(find.text('試験が不合格'), findsOneWidget);
    expect(find.text('公開する'), findsOneWidget);
  });

  testWidgets('通知を押すと、その実行の経過を開く', (t) async {
    final opened = ValueNotifier<String?>(null);
    await open(t, opened: opened);
    opened.value = 'r11';
    await settle(t);
    expect(find.text('試験が不合格'), findsOneWidget);
    expect(opened.value, isNull);
  });

  testWidgets('閉じた状態から通知で開いても、題名と「最優先でやり直す」が出る', (t) async {
    final calls = await open(t, opened: ValueNotifier('r99'));
    expect(find.text('経過'), findsWidgets);
    expect(find.text('Widget Pro を公開できなかった'), findsOneWidget);
    await t.tap(find.text('最優先でやり直す'));
    await settle(t);
    expect(sent(calls), contains('retry_run'));
  });

  testWidgets('待ちを開いている間に始まったら、題名と操作も今の状態に変わる', (t) async {
    await open(t, other: (name) => name == 'get_run' ? {'ok': true, 'run': {'status': 'running'}, 'jobs': [], 'item': item(13, 'running', at(18, 29), 'Widget Pro を TestFlight へ送っている')} : {'ok': true});
    await t.tap(find.text('Widget Pro を TestFlight へ送る'));
    await settle(t);
    expect(find.text('Widget Pro を TestFlight へ送っている'), findsOneWidget);
    expect(find.text('取り消す'), findsNothing);
  });

  group('読み進めた後の読み直し', () {
    Map<String, dynamic> page(List<int> runs, int? next, {List<int> waiting = const []}) => {
          ...scene(), 'stopped': [], 'running': [],
          'upcoming': [for (final n in waiting) item(n, 'waiting', at(18, 0), '実行 $n')],
          'done': [for (final n in runs) item(n, 'done', at(0, 0) + n * 60000, '実行 $n')], 'next_before': next,
        };
    testWidgets('新しい実行で 1 ページ目から押し出された行が消えない。やり直した行を二重に出さない', (t) async {
      var top = page([4, 3], 3);
      final calls = await open(t, size: const Size(390, 2400), timeline: (a) => a['before'] == null ? top : page([2, 1], null));
      expect(calls.where((c) => c.$2['before'] == 3).length, 1); // 画面が埋まらないので、触らなくても続きを読む
      top = page([5, 4], 4, waiting: [1]);
      await t.pump(const Duration(seconds: 61));
      await settle(t);
      for (final n in [5, 4, 3, 2, 1]) {
        expect(find.text('実行 $n'), findsOneWidget, reason: '$n');
      }
      expect(t.takeException(), isNull);
    });
    testWidgets('答えが 0 件でも続きがあれば読み、「まだありません」と書かない', (t) async {
      var n = 0;
      await open(t, timeline: (a) => page([], 100 - n++));
      expect(n, 4);
      expect(find.textContaining('まだありません'), findsNothing);
      expect(find.text('続きを読む'), findsOneWidget);
    });
  });

  testWidgets('絞ったアプリに定義が無ければ、ほかのアプリを並べない。送れない理由は定義が 1 つでも出す', (t) async {
    await open(t, timeline: (a) {
      final s = scene();
      ((s['apps'] as List).first as Map)['deploy'] = target(null, 0, [], files: [{'file': '.upbeater/deploy.yml', 'name': 'deploy', 'default': false, 'blocked': '入力（target）が必要なため、ここからは送れません'}]);
      return s;
    });
    await t.tap(find.text('Notes').first);
    await settle(t);
    await t.tap(find.text('TestFlight へ送る'));
    await settle(t);
    expect(find.text('このアプリには TestFlight の定義がありません'), findsOneWidget);
    expect(find.byType(LinkLine), findsNothing);
    await t.tap(find.byTooltip('閉じる'));
    await settle(t);
    await t.tap(find.text('Widget Pro').first);
    await settle(t);
    await t.tap(find.text('公開する'));
    await settle(t);
    expect(find.text('入力（target）が必要なため、ここからは送れません'), findsOneWidget);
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

  testWidgets('続きは下へ読み進めて読み、同じ行を重ねない', (t) async {
    var n = 0;
    final calls = await open(t, timeline: (a) => {...scene(), 'next_before': n++ == 0 ? 123 : null});
    await t.drag(find.byType(SingleChildScrollView).last, const Offset(0, -3000));
    await settle(t);
    expect(calls.where((c) => c.$2['before'] == 123).length, 1);
    expect(find.text('Notes を TestFlight へ送った'), findsOneWidget);
  });

  test('時刻・日付・経過時間の文', () {
    final now = DateTime(2026, 12, 22, 18, 30);
    expect(whenLabel(DateTime(2026, 12, 22, 9, 5), now), '9:05');
    expect(whenLabel(DateTime(2026, 12, 21, 9, 5), now), '12月21日 9:05');
    expect(dayLabel(DateTime(2026, 12, 21, 23), now), '昨日　12月21日');
    expect(dayLabel(DateTime(2025, 12, 21), now), '2025年12月21日');
    expect(elapsedLabel(const Duration(minutes: 3, seconds: 5)), '3 分 05 秒経過');
  });

  for (final (name, size) in [('iPhone', phone), ('iPhone 横', const Size(844, 390)), ('iPad', const Size(820, 1180)), ('Mac', mac), ('狭い', const Size(320, 568))]) {
    for (final b in Brightness.values) {
      testWidgets('崩れない・押せる所は 44 以上（$name・${b.name}・文字 2 倍まで）', (t) async {
        for (final scale in [1.0, 2.0]) {
          await open(t, size: size, b: b, scale: scale);
          expect(t.takeException(), isNull);
          for (final e in find.byType(TextButton).evaluate()) {
            expect(e.size!.height, greaterThanOrEqualTo(44));
          }
          await t.tap(find.text('公開する').last);
          await settle(t);
          expect(t.takeException(), isNull);
          await t.pumpWidget(const SizedBox());
        }
      });
    }
  }

  test('文字の色は、明暗とも地に対して 4.5 以上', () {
    double lum(Color c) => c.computeLuminance();
    double ratio(Color a, Color b) => (lum(a) > lum(b) ? lum(a) + .05 : lum(b) + .05) / (lum(a) > lum(b) ? lum(b) + .05 : lum(a) + .05);
    for (final b in Brightness.values) {
      final t = buildTheme(b);
      expect(ratio(t.colorScheme.onSurface, t.colorScheme.surface), greaterThan(4.5));
      expect(ratio(t.muted, t.colorScheme.surface), greaterThan(4.5));
      expect(ratio(t.alertMark, t.colorScheme.surface), greaterThan(3));
      expect(ratio(t.workingMark, t.colorScheme.surface), greaterThan(3));
      expect(t.textTheme.bodyMedium!.fontSize, 15);
      expect(t.textTheme.labelMedium!.fontSize, 12);
    }
  });
}
