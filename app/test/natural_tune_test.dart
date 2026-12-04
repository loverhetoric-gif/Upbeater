// NATURAL TUNE.（RhetoricISM 第1層 11）と、動きを減らす設定（第2層 10）・起動演出（LAUNCH-MOTION.md §4-1・§5）の試験
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rhetoricism_launch_motion/rhetoric_launch_motion.dart';
import 'package:upbeater/core/natural_tune.dart';
import 'package:upbeater/natural_tune_service.dart';
import 'package:upbeater/ui/launch_shell.dart';
import 'package:upbeater/ui/theme.dart';

class _MemoryStore implements TuneLevelStore {
  TuneLevel? saved;
  _MemoryStore([this.saved]);
  @override
  Future<TuneLevel?> load() async => saved;
  @override
  Future<void> save(TuneLevel level) async => saved = level;
}

const _channel = MethodChannel(naturalTuneChannelName);

/// 下から上がってくる画面の切り替え（動きの有無を位置で確かめるため）
final _slideTheme = ThemeData(
  pageTransitionsTheme: const PageTransitionsTheme(builders: {TargetPlatform.android: FadeUpwardsPageTransitionsBuilder()}),
);

void _answer(Map<String, Object?>? readings) {
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (call) async {
    if (call.method != 'readings') return null;
    if (readings == null) throw PlatformException(code: 'unavailable');
    return readings;
  });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final vectors = jsonDecode(File('test/fixtures/natural_tune_vectors.json').readAsStringSync()) as Map<String, dynamic>;

  group('判定（PLEATS. と同じ見本）', () {
    for (final v in (vectors['levels'] as List).cast<Map<String, dynamic>>()) {
      test(v['name'] as String, () {
        final r = v['r'] as Map<String, dynamic>;
        final readings = TuneReadings(
          memoryGB: (r['memoryGB'] as num?)?.toDouble(),
          cores: r['cores'] as int?,
          thermal: r['thermal'] as int?,
          lowPower: r['lowPower'] as bool?,
          memoryPressure: r['memoryPressure'] as bool? ?? false,
        );
        expect(NaturalTune.level(readings).name, v['expected']);
      });
    }
    for (final v in (vectors['settles'] as List).cast<Map<String, dynamic>>()) {
      test(v['name'] as String, () {
        final (level, pending) = NaturalTune.settle(
          applied: TuneLevel.parse(v['applied'] as String)!,
          computed: TuneLevel.parse(v['computed'] as String)!,
          pendingSince: v['pendingSince'] as int?,
          now: v['now'] as int,
        );
        expect(level.name, v['expected']);
        expect(pending, v['expectedPending']);
      });
    }
  });

  group('実行役', () {
    tearDown(() => _answer(null));

    test('保存した段階ですぐ立ち上げ、読み直して決め直す（決まり 6）', () async {
      var now = 0;
      final store = _MemoryStore(TuneLevel.saver);
      _answer({'memoryGB': 7.5, 'thermal': 0, 'lowPower': false});
      final s = NaturalTuneService(store: store, now: () => now, cores: 8, refreshHz: () => 120, osVersion: 'test');
      await s.init();
      // 「省」から上げるのは 60 秒待ってから（決まり 3）
      await s.refresh();
      expect(s.level, TuneLevel.saver);
      now = 60000;
      await s.refresh();
      expect(s.level, TuneLevel.high);
      expect(store.saved, TuneLevel.high);
      s.dispose();
    });

    test('節電になったらすぐ「省」（決まり 2）', () async {
      _answer({'memoryGB': 7.5, 'thermal': 0, 'lowPower': true});
      final s = NaturalTuneService(store: _MemoryStore(TuneLevel.high), now: () => 0, cores: 8, refreshHz: () => 60, osVersion: 'test');
      await s.init();
      await s.refresh();
      expect(s.level, TuneLevel.saver);
      s.dispose();
    });

    test('部品が無い端末は「標準」とみなす（決まり 4）', () async {
      _answer(null);
      final s = NaturalTuneService(store: _MemoryStore(), now: () => 0, cores: 8, refreshHz: () => null, osVersion: 'test');
      await s.init();
      await s.refresh();
      expect(s.level, TuneLevel.standard);
      s.dispose();
    });

    test('メモリ不足の知らせはすぐ「省」', () async {
      _answer({'memoryGB': 7.5, 'thermal': 0, 'lowPower': false});
      final s = NaturalTuneService(store: _MemoryStore(TuneLevel.high), now: () => 0, cores: 8, refreshHz: () => 60, osVersion: 'test');
      await s.init();
      s.didHaveMemoryPressure();
      expect(s.level, TuneLevel.saver);
      s.dispose();
    });
  });

  group('起動演出と動きを減らす設定', () {
    Future<NaturalTuneService> tune(TuneLevel level) async {
      _answer(null);
      final s = NaturalTuneService(store: _MemoryStore(level), now: () => 0, cores: 8, refreshHz: () => 60, osVersion: 'test');
      await s.init();
      return s;
    }

    Widget app(NaturalTuneService s, {bool disableAnimations = false}) => NaturalTuneScope(
          notifier: s,
          child: MediaQuery(
            data: MediaQueryData(disableAnimations: disableAnimations, size: const Size(390, 844)),
            child: MaterialApp(
              theme: buildTheme(Brightness.light),
              builder: (context, child) => RhetoricShell(child: child!),
              home: const Scaffold(body: Text('本画面')),
            ),
          ),
        );

    const sizes = {'スマホ': Size(360, 740), 'タブレット': Size(820, 1180), 'PC': Size(1440, 900)};
    for (final e in sizes.entries) {
      testWidgets('コールド起動で短縮版を流し、完成して 0.4 秒止め 0.3 秒で溶けて本画面へ（${e.key}）', (t) async {
        t.view.physicalSize = e.value;
        t.view.devicePixelRatio = 1;
        addTearDown(t.view.reset);
        final s = await tune(TuneLevel.high);
        await t.pumpWidget(app(s));
        expect(find.byType(RhetoricLaunchScreen), findsOneWidget);
        expect(find.text('本画面'), findsOneWidget);
        await t.pump(const Duration(milliseconds: 3300));
        expect(find.byType(RhetoricLaunchScreen), findsOneWidget);
        // 3.4 秒で完成 → 0.4 秒止める → 0.3 秒で溶ける
        await t.pump(const Duration(milliseconds: 200));
        await t.pump(const Duration(milliseconds: 400));
        await t.pump(const Duration(milliseconds: 300));
        await t.pump(const Duration(milliseconds: 50));
        expect(find.byType(RhetoricLaunchScreen), findsNothing);
        expect(t.takeException(), isNull);
        s.dispose();
      });
    }

    testWidgets('演出中のタップで完成形へ飛ぶ', (t) async {
      final s = await tune(TuneLevel.high);
      await t.pumpWidget(app(s));
      await t.pump(const Duration(milliseconds: 500));
      await t.tap(find.byType(RhetoricLaunchMotion));
      await t.pump();
      await t.pump(const Duration(milliseconds: 400));
      await t.pump(const Duration(milliseconds: 350));
      expect(find.byType(RhetoricLaunchScreen), findsNothing);
      s.dispose();
    });

    for (final c in [('「省」', TuneLevel.saver, false), ('動きを減らす設定', TuneLevel.high, true)]) {
      testWidgets('${c.$1}では最初から完成形（止める・溶けるは同じ）', (t) async {
        final s = await tune(c.$2);
        await t.pumpWidget(app(s, disableAnimations: c.$3));
        await t.pump();
        await t.pump(const Duration(milliseconds: 400));
        await t.pump(const Duration(milliseconds: 350));
        expect(find.byType(RhetoricLaunchScreen), findsNothing);
        s.dispose();
      });

      testWidgets('${c.$1}では画面の切り替えの動きを止める', (t) async {
        final s = await tune(c.$2);
        await t.pumpWidget(NaturalTuneScope(
          notifier: s,
          child: MediaQuery(
            data: MediaQueryData(disableAnimations: c.$3, size: const Size(390, 844)),
            child: MaterialApp(
              theme: _slideTheme,
              builder: (context, child) => RhetoricShell(showLaunch: false, child: child!),
              home: Builder(
                builder: (context) => TextButton(
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const Text('次の画面'))),
                  child: const Text('進む'),
                ),
              ),
            ),
          ),
        ));
        await t.tap(find.text('進む'));
        await t.pump();
        // 動きが無ければ、1 コマで次の画面が出そろう（前の画面は木から外れる前でも、位置は動かない）
        await t.pump(const Duration(milliseconds: 1));
        expect(find.text('次の画面'), findsOneWidget);
        expect(t.getTopLeft(find.text('次の画面')).dy, 0);
        s.dispose();
      });
    }

    testWidgets('「高」では画面の切り替えに動きがある', (t) async {
      final s = await tune(TuneLevel.high);
      await t.pumpWidget(NaturalTuneScope(
        notifier: s,
        child: MaterialApp(
          theme: _slideTheme,
          builder: (context, child) => RhetoricShell(showLaunch: false, child: child!),
          home: Builder(
            builder: (context) => TextButton(
              onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const Text('次の画面'))),
              child: const Text('進む'),
            ),
          ),
        ),
      ));
      await t.tap(find.text('進む'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 50));
      expect(t.getTopLeft(find.text('次の画面')).dy, greaterThan(0));
      await t.pumpAndSettle();
      s.dispose();
    });
  });
}
