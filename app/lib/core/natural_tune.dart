/// NATURAL TUNE.（RhetoricISM の NATURAL-TUNE.md・PRINCIPLES 第1層 11）の判定。画面にも OS にも触れない純粋な関数だけを置く。
/// 判定は PLEATS.（iPhone・Android）の NaturalTune と同じ。試験の見本は test/fixtures/natural_tune_vectors.json
library;

/// 基準の値。正本は RhetoricISM の tokens/tokens.json の naturalTune（値を変える時は正本が先）
class NaturalTuneTokens {
  /// メモリ（GB）がこれ以下なら「省」
  static const memorySaverAtOrBelowGb = 2.0;

  /// メモリ（GB）がこれ以下なら「標準」
  static const memoryStandardAtOrBelowGb = 4.0;

  /// CPU の数がこれ以下なら「省」
  static const cpuSaverAtOrBelow = 2;

  /// CPU の数がこれ以下なら「標準」
  static const cpuStandardAtOrBelow = 4;

  /// 発熱のレベル（0 ふつう・1 やや高い（fair）・2 高い（serious）・3 危険）がこれ以上なら「標準」
  static const thermalStandardAt = 1;

  /// 発熱のレベルがこれ以上なら「省」
  static const thermalSaverAt = 2;

  /// 「省」から上げるまでに、状態が落ち着いてから待つ時間（秒）
  static const recoverAfterSeconds = 60;

  /// 「標準」の画面の書き換えの上限（回/秒）
  static const standardRefreshHz = 60;

  /// 「標準」の重い処理の同時実行の数
  static const standardConcurrency = 2;

  /// 「省」の重い処理の同時実行の数
  static const saverConcurrency = 1;
}

/// 3 つの段階。アプリの各部分はこの段階だけを見て動きを変える（6 項目を個別に見ない）
enum TuneLevel {
  saver('省'),
  standard('標準'),
  high('高');

  const TuneLevel(this.label);

  /// 画面に出す名前
  final String label;

  /// 厳しさの順位（小さいほど厳しい）
  int get rank => index;

  /// 装飾的な動きを止めるか（「省」）
  bool get stopsDecorativeMotion => this == TuneLevel.saver;

  /// 背景の同期を前面にいる時だけにするか（「省」）
  bool get foregroundSyncOnly => this == TuneLevel.saver;

  /// 重い処理の同時実行の数（「高」は CPU の数に合わせる）
  int concurrency(int? cores) => switch (this) {
        TuneLevel.high => (cores == null || cores < 1) ? NaturalTuneTokens.standardConcurrency : cores,
        TuneLevel.standard => NaturalTuneTokens.standardConcurrency,
        TuneLevel.saver => NaturalTuneTokens.saverConcurrency,
      };

  static TuneLevel lowest(Iterable<TuneLevel> levels) =>
      levels.fold(TuneLevel.high, (a, b) => b.rank < a.rank ? b : a);

  static TuneLevel? parse(String? name) {
    for (final l in TuneLevel.values) {
      if (l.name == name) return l;
    }
    return null;
  }
}

/// 端末から読み取った値。読めない項目は null（決まり 4：「標準」とみなす）
class TuneReadings {
  const TuneReadings({
    this.memoryGB,
    this.cores,
    this.thermal,
    this.lowPower,
    this.memoryPressure = false,
    this.refreshHz,
    this.osVersion,
  });

  /// 本体のメモリ（GB）
  final double? memoryGB;

  /// CPU の数
  final int? cores;

  /// 発熱のレベル（0 ふつう・1 やや高い・2 高い・3 危険）
  final int? thermal;

  /// 節電（低電力・省電力）モード
  final bool? lowPower;

  /// メモリ不足の知らせを受けてから、まだ落ち着いていない
  final bool memoryPressure;

  /// ディスプレイの最大のリフレッシュレート（Hz）。段階は変えず、動きのなめらかさの上限に使う
  final double? refreshHz;

  /// OS のバージョン（表示用。段階は変えない）
  final String? osVersion;

  TuneReadings copyWith({bool? memoryPressure}) => TuneReadings(
        memoryGB: memoryGB,
        cores: cores,
        thermal: thermal,
        lowPower: lowPower,
        memoryPressure: memoryPressure ?? this.memoryPressure,
        refreshHz: refreshHz,
        osVersion: osVersion,
      );

  /// 端末の部品（MethodChannel）の答えから作る。形の違う値は読めない項目として扱う
  factory TuneReadings.fromMap(Map<Object?, Object?> m, {int? cores, double? refreshHz, String? osVersion}) {
    final mem = m['memoryGB'];
    final th = m['thermal'];
    final lp = m['lowPower'];
    return TuneReadings(
      memoryGB: mem is num ? mem.toDouble() : null,
      cores: cores,
      thermal: th is int ? th : null,
      lowPower: lp is bool ? lp : null,
      refreshHz: refreshHz,
      osVersion: osVersion,
    );
  }
}

/// 判定（純粋な関数）
class NaturalTune {
  static TuneLevel memoryLevel(double? gb) {
    if (gb == null || gb <= 0) return TuneLevel.standard;
    if (gb <= NaturalTuneTokens.memorySaverAtOrBelowGb) return TuneLevel.saver;
    if (gb <= NaturalTuneTokens.memoryStandardAtOrBelowGb) return TuneLevel.standard;
    return TuneLevel.high;
  }

  static TuneLevel cpuLevel(int? cores) {
    if (cores == null || cores <= 0) return TuneLevel.standard;
    if (cores <= NaturalTuneTokens.cpuSaverAtOrBelow) return TuneLevel.saver;
    if (cores <= NaturalTuneTokens.cpuStandardAtOrBelow) return TuneLevel.standard;
    return TuneLevel.high;
  }

  static TuneLevel thermalLevel(int? t) {
    if (t == null) return TuneLevel.standard;
    if (t >= NaturalTuneTokens.thermalSaverAt) return TuneLevel.saver;
    if (t >= NaturalTuneTokens.thermalStandardAt) return TuneLevel.standard;
    return TuneLevel.high;
  }

  static TuneLevel powerLevel(bool? lowPower) {
    if (lowPower == null) return TuneLevel.standard;
    return lowPower ? TuneLevel.saver : TuneLevel.high;
  }

  /// 一番厳しい項目に合わせる（決まり 1・2・4）
  static TuneLevel level(TuneReadings r) => TuneLevel.lowest([
        memoryLevel(r.memoryGB),
        cpuLevel(r.cores),
        thermalLevel(r.thermal),
        powerLevel(r.lowPower),
        r.memoryPressure ? TuneLevel.saver : TuneLevel.high,
      ]);

  /// 下げるのはすぐ、上げるのは状態が落ち着いてから一定時間（60 秒）たってから（決まり 3）。
  /// 戻り値は（当てる段階、上げるのを待ち始めた時刻（ミリ秒）。待っていなければ null）
  static (TuneLevel, int?) settle({required TuneLevel applied, required TuneLevel computed, required int? pendingSince, required int now}) {
    if (computed.rank <= applied.rank) return (computed, null);
    if (pendingSince == null) return (applied, now);
    return now - pendingSince >= NaturalTuneTokens.recoverAfterSeconds * 1000 ? (computed, null) : (applied, pendingSince);
  }
}
