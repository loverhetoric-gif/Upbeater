import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:path_provider/path_provider.dart';

import 'core/natural_tune.dart';

/// 端末の部品（iOS・macOS・Android の MethodChannel）の名前。
/// readings で { memoryGB, thermal, lowPower } を返し、発熱・節電が変わると changed を呼んでくる
const naturalTuneChannelName = 'upbeater/natural_tune';

/// 判定した段階の保存先（決まり 6：次回は保存した結果ですぐ立ち上げる）
abstract class TuneLevelStore {
  Future<TuneLevel?> load();
  Future<void> save(TuneLevel level);
}

/// アプリの保存領域のファイルに段階の名前だけを置く（端末の情報そのものは保存しない）
class FileTuneLevelStore implements TuneLevelStore {
  Future<File> _file() async => File('${(await getApplicationSupportDirectory()).path}/upbeater/natural_tune.json');

  @override
  Future<TuneLevel?> load() async {
    try {
      final f = await _file();
      if (!await f.exists()) return null;
      final m = jsonDecode(await f.readAsString());
      return m is Map ? TuneLevel.parse(m['level'] as String?) : null;
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> save(TuneLevel level) async {
    try {
      final f = await _file();
      await f.parent.create(recursive: true);
      await f.writeAsString(jsonEncode({'level': level.name}));
    } catch (_) {
      // 保存できなくても、次回は読み直して判定する
    }
  }
}

/// NATURAL TUNE. の実行役。端末の 6 項目を読み、高・標準・省のどれを当てるかを決めて知らせる。
/// 読み取った値は端末の中だけで使い、外へ送らない（NATURAL-TUNE.md §4）
class NaturalTuneService extends ChangeNotifier with WidgetsBindingObserver {
  NaturalTuneService({
    MethodChannel? channel,
    TuneLevelStore? store,
    int Function()? now,
    int? cores,
    double? Function()? refreshHz,
    String? osVersion,
  })  : _channel = channel ?? const MethodChannel(naturalTuneChannelName),
        _store = store ?? FileTuneLevelStore(),
        _now = now ?? (() => DateTime.now().millisecondsSinceEpoch),
        _cores = cores ?? Platform.numberOfProcessors,
        _refreshHz = refreshHz ?? _displayRefreshHz,
        _osVersion = osVersion ?? Platform.operatingSystemVersion;

  final MethodChannel _channel;
  final TuneLevelStore _store;
  final int Function() _now;
  final int _cores;
  final double? Function() _refreshHz;
  final String _osVersion;

  TuneLevel _level = TuneLevel.standard;
  TuneReadings _readings = const TuneReadings();
  int? _pendingSince;
  bool _memoryPressure = false;
  Timer? _recoverTimer;
  Timer? _pressureTimer;
  bool _started = false;

  /// いま当てている段階
  TuneLevel get level => _level;

  /// 最後に読んだ値
  TuneReadings get readings => _readings;

  /// 保存した段階ですぐ立ち上げ、裏で読み直す（決まり 6）
  Future<void> init() async {
    if (_started) return;
    _started = true;
    final saved = await _store.load();
    if (saved != null) _level = saved;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'changed') await refresh();
      return null;
    });
    WidgetsBinding.instance.addObserver(this);
    unawaited(refresh());
  }

  /// 端末の値を読み直し、段階を決め直す
  Future<void> refresh() async {
    Map<Object?, Object?> raw = const {};
    try {
      raw = await _channel.invokeMapMethod<Object?, Object?>('readings') ?? const {};
    } catch (_) {
      // 部品が無い・読めない端末は、読めない項目として「標準」とみなす（決まり 4）
    }
    _readings = TuneReadings.fromMap(raw, cores: _cores, refreshHz: _refreshHz(), osVersion: _osVersion)
        .copyWith(memoryPressure: _memoryPressure);
    _apply();
  }

  void _apply() {
    final computed = NaturalTune.level(_readings);
    final (next, pending) = NaturalTune.settle(applied: _level, computed: computed, pendingSince: _pendingSince, now: _now());
    _pendingSince = pending;
    _recoverTimer?.cancel();
    if (pending != null) {
      // 上げるのを待っている間は、待ち時間が過ぎたところで決め直す
      final wait = NaturalTuneTokens.recoverAfterSeconds * 1000 - (_now() - pending);
      _recoverTimer = Timer(Duration(milliseconds: wait < 0 ? 0 : wait), _apply);
    }
    if (next != _level) {
      _level = next;
      unawaited(_store.save(next));
      notifyListeners();
    } else if (pending == null) {
      unawaited(_store.save(next));
    }
  }

  /// 前面に戻った時に読み直す（バックグラウンドの間に発熱・節電が変わっていることがある）
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(refresh());
  }

  /// メモリ不足の知らせはすぐ「省」にし、落ち着くまで（60 秒）続ける
  @override
  void didHaveMemoryPressure() {
    _memoryPressure = true;
    _pressureTimer?.cancel();
    _pressureTimer = Timer(const Duration(seconds: NaturalTuneTokens.recoverAfterSeconds), () {
      _memoryPressure = false;
      unawaited(refresh());
    });
    _readings = _readings.copyWith(memoryPressure: true);
    _apply();
  }

  @override
  void dispose() {
    _recoverTimer?.cancel();
    _pressureTimer?.cancel();
    if (_started) {
      WidgetsBinding.instance.removeObserver(this);
      _channel.setMethodCallHandler(null);
    }
    super.dispose();
  }

  static double? _displayRefreshHz() {
    try {
      final displays = PlatformDispatcher.instance.displays;
      if (displays.isEmpty) return null;
      return displays.map((d) => d.refreshRate).reduce((a, b) => a > b ? a : b);
    } catch (_) {
      return null;
    }
  }
}

/// 画面の木に段階を渡す。各画面は [NaturalTuneScope.levelOf] か [reduceMotionOf] だけを見る
class NaturalTuneScope extends InheritedNotifier<NaturalTuneService> {
  const NaturalTuneScope({super.key, required NaturalTuneService super.notifier, required super.child});

  /// いまの段階。木に無い時（試験など）は「標準」
  static TuneLevel levelOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<NaturalTuneScope>()?.notifier?.level ?? TuneLevel.standard;
}

/// 装飾的な動きを止めるか。OS の「視差効果を減らす」「アニメーションを削除」（PRINCIPLES 第2層 10。決まり 5 で段階より優先）か、
/// NATURAL TUNE. が「省」の時に true
bool reduceMotionOf(BuildContext context) =>
    MediaQuery.maybeDisableAnimationsOf(context) == true || NaturalTuneScope.levelOf(context).stopsDecorativeMotion;
