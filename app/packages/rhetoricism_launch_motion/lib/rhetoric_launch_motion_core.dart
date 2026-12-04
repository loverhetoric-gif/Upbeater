// RhetoricISM — 起動演出（Flutter）の計算の核。画面にも Flutter にも触れない純粋な関数（dart だけで試験できる）。
// 数値は rhetoric_launch_motion_tokens.dart（tokens/launch-motion.json から自動生成）だけを読む。
// Web・Apple・Android の部品と同じ手順で、試験で数値を突き合わせる。使い方と決まりは LAUNCH-MOTION.md。
import 'dart:math' as math;

import 'rhetoric_launch_motion_tokens.dart';

class RILaunchState {
  final double outlineVisible, outlineOpacity;
  final double squareOpacity;
  final double dotOpacity, dotX, dotY, dotS;
  final double letterInOpacity, letterInY;
  final double iconX, iconY, iconS;
  final double wordX;
  final double lX, lY, lS;

  /// 0xRRGGBB
  final int lColor;
  const RILaunchState({
    required this.outlineVisible, required this.outlineOpacity, required this.squareOpacity,
    required this.dotOpacity, required this.dotX, required this.dotY, required this.dotS,
    required this.letterInOpacity, required this.letterInY,
    required this.iconX, required this.iconY, required this.iconS, required this.wordX,
    required this.lX, required this.lY, required this.lS, required this.lColor,
  });
}

double Function(double) _bezier(List<double> p) {
  final x1 = p[0], y1 = p[1], x2 = p[2], y2 = p[3];
  final cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  final cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  double sx(double u) => ((ax * u + bx) * u + cx) * u;
  double sy(double u) => ((ay * u + by) * u + cy) * u;
  double dx(double u) => (3 * ax * u + 2 * bx) * u + cx;
  return (double x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    var u = x;
    for (var i = 0; i < 8; i++) {
      final e = sx(u) - x;
      if (e.abs() < 1e-9) return sy(u);
      final d = dx(u);
      if (d.abs() < 1e-9) break;
      u -= e / d;
    }
    var lo = 0.0, hi = 1.0;
    u = x;
    for (var i = 0; i < 60; i++) {
      final e = sx(u);
      if ((e - x).abs() < 1e-9) break;
      if (e < x) {
        lo = u;
      } else {
        hi = u;
      }
      u = (lo + hi) / 2;
    }
    return sy(u);
  };
}

final Map<String, double Function(double)> _ease = {for (final e in RILaunchTokens.easing.entries) e.key: _bezier(e.value)};
double _easeInOutCubic(double t) => t < 0.5 ? 4 * t * t * t : 1 - math.pow(-2 * t + 2, 3).toDouble() / 2;
double _smoothstep(double a, double b, double x) {
  final u = math.min(1.0, math.max(0.0, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
}

List<double> _lerp(List<double> a, List<double> b, double f) => [for (var i = 0; i < a.length; i++) a[i] + (b[i] - a[i]) * f];

/// 区間ごとの緩急つきの補間。最初より前は最初の値、最後より後は最後の値のまま
List<double> riLaunchSample(List<RILaunchKey> keys, double t) {
  if (t <= keys.first.t) return List.of(keys.first.v);
  final last = keys.last;
  if (t >= last.t) return List.of(last.v);
  for (var i = 0; i < keys.length - 1; i++) {
    final a = keys[i], b = keys[i + 1];
    if (t >= a.t && t < b.t) {
      final span = b.t - a.t;
      if (span <= 0) return List.of(b.v);
      final p = (t - a.t) / span;
      final q = a.e == null ? p : _ease[a.e]!(p);
      return _lerp(a.v, b.v, q);
    }
  }
  return List.of(last.v);
}

List<double> _rgb(int c) => [((c >> 16) & 0xFF).toDouble(), ((c >> 8) & 0xFF).toDouble(), (c & 0xFF).toDouble()];
// JavaScript の Math.round と同じ丸め（.5 は上へ）
double _jsRound(double x) => (x + 0.5).floorToDouble();
List<double> _mix(int c0, int c1, double w) => _lerp(_rgb(c0), _rgb(c1), w).map(_jsRound).toList();

const double _s = RILaunchTokens.iconSide;
const double _z = RILaunchTokens.introScale;
const double _k = (_s / 1000) * RILaunchTokens.inIconLScale / RILaunchTokens.lScale;
const double _tx0 = RILaunchTokens.iconLeft + (_s / 1000) * RILaunchTokens.inIconLX - RILaunchTokens.lTX * _k;
const double _ty0 = RILaunchTokens.iconTop + (_s / 1000) * RILaunchTokens.inIconLY - RILaunchTokens.lTY * _k;
const double _a0 = RILaunchTokens.centerX + _z * RILaunchTokens.iconScaleBase;
const double _b0 = RILaunchTokens.centerY * (1 - _z);
const double _dx0 = _a0 + _z * RILaunchTokens.iconLeftShift - RILaunchTokens.wordShiftBase;

class _Travel {
  final List<double> icon, l;
  final double dx, w;
  _Travel(this.icon, this.dx, this.l, this.w);
}

/// 工程④の i 番目の見本。正本は 60 個の見本のあいだを直線でつなぐ
_Travel _travelSample(int i) {
  const n = RILaunchTokens.travelSamples;
  final p = _easeInOutCubic(i / n);
  final z = _z + (1 - _z) * p, a = _a0 * (1 - p), b = _b0 * (1 - p), dx = _dx0 * (1 - p);
  final s1 = z * _k, x1 = z * _tx0 + a, y1 = z * _ty0 + b;
  final g = (RILaunchTokens.lHeadX + dx) - (s1 * RILaunchTokens.lHeadX + x1);
  final w = i == n ? 1.0 : _smoothstep(-RILaunchTokens.mergeBand, RILaunchTokens.mergeBand, g);
  return _Travel([a, b, z], dx, [x1 + (dx - x1) * w, y1 - y1 * w, s1 + (1 - s1) * w], w);
}

/// 時刻 t（秒）・地（'dark' / 'light'）・時刻の表（省くと短縮版）の状態
RILaunchState riLaunchState(double t, String theme, [RILaunchTimeline tl = RILaunchTokens.short]) {
  final pal = RILaunchTokens.palette[theme]!;
  final o = riLaunchSample(tl.outline, t);
  final sq = riLaunchSample(tl.square, t);
  final df = riLaunchSample(tl.dotFade, t);
  final d = riLaunchSample(tl.dot, t);
  final li = riLaunchSample(tl.letterIn, t);
  const n = RILaunchTokens.travelSamples;
  final u = math.min(1.0, math.max(0.0, (t - tl.travelStart) / tl.travelDuration)) * n;
  final i0 = math.min(n, u.floor()), i1 = math.min(n, i0 + 1), f = u - i0;
  final s0 = _travelSample(i0), s1 = _travelSample(i1);
  final icon = _lerp(s0.icon, s1.icon, f);
  final l = _lerp(s0.l, s1.l, f);
  final dx = s0.dx + (s1.dx - s0.dx) * f;
  final c = _lerp(_mix(pal.lInsideIcon, pal.text, s0.w), _mix(pal.lInsideIcon, pal.text, s1.w), f).map((x) => _jsRound(x).toInt()).toList();
  return RILaunchState(
    outlineVisible: 1 - o[0], outlineOpacity: o[1], squareOpacity: sq[0],
    dotOpacity: df[0], dotX: d[0], dotY: d[1], dotS: d[2],
    letterInOpacity: li[0], letterInY: li[1],
    iconX: icon[0], iconY: icon[1], iconS: icon[2], wordX: dx,
    lX: l[0], lY: l[1], lS: l[2], lColor: (c[0] << 16) | (c[1] << 8) | c[2],
  );
}
