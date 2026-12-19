/// TestFlight のまとめ送りの待ち時間（Hub の get_testflight_settings の答え）と範囲の検査。
/// 範囲は Hub と Mac の送り判定（upbeater-testflight）と同じ：静けさ 0〜240 分・最長 10〜1440 分・最長 ≧ 静けさ
class TestflightWait {
  const TestflightWait(this.quietMinutes, this.maxWaitMinutes);
  factory TestflightWait.fromJson(Object? j) {
    final m = j is Map<String, dynamic> ? j : const <String, dynamic>{};
    return TestflightWait((m['quiet_minutes'] as num?)?.toInt() ?? 20, (m['max_wait_minutes'] as num?)?.toInt() ?? 60);
  }
  final int quietMinutes;
  final int maxWaitMinutes;
  Map<String, int> toJson() => {'quiet_minutes': quietMinutes, 'max_wait_minutes': maxWaitMinutes};
}

class TestflightSettings {
  TestflightSettings.fromJson(Map<String, dynamic> j)
      : defaults = TestflightWait.fromJson(j['default']),
        apps = {
          for (final e in ((j['apps'] as Map<String, dynamic>?) ?? const {}).entries) e.key.toLowerCase(): TestflightWait.fromJson(e.value),
        };
  final TestflightWait defaults;
  final Map<String, TestflightWait> apps;

  /// 登録名（リポジトリの名前。大文字小文字は同じアプリ）の上書き。無ければ null
  TestflightWait? overrideFor(String repoFullName) => apps[appKey(repoFullName)];
}

/// owner/name から登録名（小文字）を作る
String appKey(String repoFullName) => repoFullName.split('/').last.trim().toLowerCase();

/// 正しければ null、外れていれば理由
String? validateWait(int? quiet, int? maxWait) {
  if (quiet == null || quiet < 0 || quiet > 240) return '静けさの待ちは 0〜240 分の整数で指定してください';
  if (maxWait == null || maxWait < 10 || maxWait > 1440) return '最長の待ちは 10〜1440 分の整数で指定してください';
  if (maxWait < quiet) return '最長の待ちは静けさの待ち以上にしてください';
  return null;
}

/// 「今すぐ送る」の答えを 1 行の文言にする
String sendNowMessage(Map<String, dynamic> r) {
  if (r['already'] == true) return '送っています';
  if (r['same_as_last'] == true) return '送ります。前回と同じ版です';
  return '送ります';
}
