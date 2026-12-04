// RhetoricISM — 起動演出（Flutter）。使い方と決まりは LAUNCH-MOTION.md。
//
//   起動画面（独自の演出が無いアプリ）：本画面の上に重ね、消えたら外す
//     if (showLaunch) RhetoricLaunchScreen(isReady: 準備が済んだか, saver: tuneLevel == TuneLevel.saver, onDismiss: () => setState(() => showLaunch = false))
//   ロゴの演出だけ（独自の演出があるアプリ。退場はアプリが行う）：
//     RhetoricLaunchMotion(saver: …, skip: タップされたか, onFinish: () => …)     // timeline を省くと短縮版
//
// 数値は rhetoric_launch_motion_tokens.dart（自動生成）、計算は rhetoric_launch_motion_core.dart の riLaunchState。
// 演出中のタップで完成形へ飛ぶ。動きを減らす設定（OS の「視差効果を減らす」「アニメーションを削除」）・NATURAL TUNE. の「省」のときは、
// 演出を流さず完成形を出して、すぐ onFinish を呼ぶ。

import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';

import 'rhetoric_launch_motion_core.dart';
import 'rhetoric_launch_motion_tokens.dart';

export 'rhetoric_launch_motion_core.dart';
export 'rhetoric_launch_motion_tokens.dart';

Color _c(int rgb) => Color(0xFF000000 | rgb);

// ---- 経路（正本の M・L・H・V・Q・Z だけを読む） ----
Path _parsePath(String d) {
  final tokens = RegExp(r'[A-Za-z]|-?\d+(?:\.\d+)?').allMatches(d).map((m) => m.group(0)!).toList();
  final path = Path();
  var i = 0;
  var cx = 0.0, cy = 0.0;
  var cmd = '';
  double next() => double.parse(tokens[i++]);
  while (i < tokens.length) {
    if (RegExp(r'[A-Za-z]').hasMatch(tokens[i])) {
      cmd = tokens[i++];
      if (cmd == 'Z') {
        path.close();
        continue;
      }
    }
    switch (cmd) {
      case 'M':
        cx = next(); cy = next();
        path.moveTo(cx, cy);
        cmd = 'L';
      case 'L':
        cx = next(); cy = next();
        path.lineTo(cx, cy);
      case 'H':
        cx = next();
        path.lineTo(cx, cy);
      case 'V':
        cy = next();
        path.lineTo(cx, cy);
      case 'Q':
        final qx = next(), qy = next();
        cx = next(); cy = next();
        path.quadraticBezierTo(qx, qy, cx, cy);
      default:
        throw StateError('未対応の経路の命令：$cmd');
    }
  }
  return path;
}

final List<Path> _glyphPaths = [for (final g in RILaunchTokens.glyphs) _parsePath(g.d)];
final Path _letterPath = _parsePath(RILaunchTokens.lPath);

/// 状態 s を描く。size に収まるように、中央に・縦横比を保って置く（正本の SVG の preserveAspectRatio と同じ）
void drawRhetoricLaunch(Canvas canvas, Size size, RILaunchState s, String theme) {
  final pal = RILaunchTokens.palette[theme]!;
  const vb = RILaunchTokens.viewBox;
  canvas.drawRect(Offset.zero & size, Paint()..color = _c(pal.ground));
  final k = (size.width / vb[2] < size.height / vb[3]) ? size.width / vb[2] : size.height / vb[3];
  canvas.save();
  canvas.translate((size.width - vb[2] * k) / 2, (size.height - vb[3] * k) / 2);
  canvas.scale(k, k);
  canvas.translate(-vb[0], -vb[1]);

  Paint fill(int rgb, [double opacity = 1]) => Paint()..color = _c(rgb).withValues(alpha: opacity.clamp(0.0, 1.0));

  // 文字（句点つき）
  canvas.save();
  canvas.translate(s.wordX, 0);
  for (var i = 0; i < _glyphPaths.length; i++) {
    final g = RILaunchTokens.glyphs[i];
    canvas.save();
    canvas.translate(g.tx, g.ty);
    canvas.scale(g.sx, g.sy);
    canvas.drawPath(_glyphPaths[i], fill(pal.text));
    canvas.restore();
  }
  canvas.drawCircle(const Offset(RILaunchTokens.periodCX, RILaunchTokens.periodCY), RILaunchTokens.periodR, fill(pal.text));
  canvas.restore();

  // アイコン
  canvas.save();
  canvas.translate(s.iconX, s.iconY);
  canvas.scale(s.iconS);
  const left = RILaunchTokens.iconLeft, top = RILaunchTokens.iconTop, side = RILaunchTokens.iconSide;
  canvas.drawRect(const Rect.fromLTWH(RILaunchTokens.coverX, RILaunchTokens.coverY, -RILaunchTokens.coverX + left + side, RILaunchTokens.coverHeight), fill(pal.ground));
  canvas.drawRect(const Rect.fromLTWH(left, top, side, side), fill(pal.square, s.squareOpacity));
  if (s.outlineOpacity > 0 && s.outlineVisible > 0) {
    final r = Path()
      ..moveTo(left, top)
      ..lineTo(left + side, top)
      ..lineTo(left + side, top + side)
      ..lineTo(left, top + side)
      ..close();
    Path shown = r;
    if (s.outlineVisible < 1) {
      final m = r.computeMetrics().first;
      shown = m.extractPath(0, m.length * s.outlineVisible);
    }
    canvas.drawPath(
      shown,
      fill(pal.text, s.outlineOpacity)
        ..style = PaintingStyle.stroke
        ..strokeWidth = RILaunchTokens.outlineWidth
        ..strokeCap = StrokeCap.butt
        ..strokeJoin = StrokeJoin.miter,
    );
  }
  if (s.dotOpacity > 0) {
    canvas.drawCircle(Offset(RILaunchTokens.dotCX + s.dotX, RILaunchTokens.dotCY + s.dotY), RILaunchTokens.dotR * s.dotS, fill(pal.dot, s.dotOpacity));
  }
  canvas.restore();

  // L
  canvas.save();
  canvas.translate(s.lX, s.lY);
  canvas.scale(s.lS);
  canvas.translate(0, s.letterInY);
  canvas.translate(RILaunchTokens.lTX, RILaunchTokens.lTY);
  canvas.scale(RILaunchTokens.lScale, -RILaunchTokens.lScale);
  canvas.drawPath(_letterPath, fill(s.lColor, s.letterInOpacity));
  canvas.restore();

  canvas.restore();
}

class _FramePainter extends CustomPainter {
  final RILaunchState state;
  final String theme;
  _FramePainter(this.state, this.theme);
  @override
  void paint(Canvas canvas, Size size) => drawRhetoricLaunch(canvas, size, state, theme);
  @override
  bool shouldRepaint(_FramePainter old) => true;
}

/// 時刻を決めて 1 コマを出す（プレビュー・試験・書き出し用）
class RhetoricLaunchFrame extends StatelessWidget {
  final double t;
  final String theme;
  final RILaunchTimeline timeline;
  const RhetoricLaunchFrame({super.key, required this.t, required this.theme, this.timeline = RILaunchTokens.short});
  @override
  Widget build(BuildContext context) => Semantics(
        label: 'LOVE rhetoric',
        child: SizedBox.expand(child: CustomPaint(painter: _FramePainter(riLaunchState(t, theme, timeline), theme))),
      );
}

/// ロゴの演出。画面いっぱいに地を塗り、中央にロゴを置く。
class RhetoricLaunchMotion extends StatefulWidget {
  /// RILaunchTokens.short（短縮版・約 3.4 秒。アプリの起動画面。既定）／RILaunchTokens.full（全編版・約 5.2 秒）
  final RILaunchTimeline timeline;

  /// NATURAL TUNE. の段階が「省」のとき true（演出を流さず完成形）
  final bool saver;

  /// 'dark' / 'light'。null なら OS の明暗に従う
  final String? theme;

  /// true になったら、その場で完成形へ飛ぶ（独自の演出のアプリが、画面全体のタップを受けて渡す）
  final bool skip;

  /// この部品の上のタップで完成形へ飛ぶか（既定 true）
  final bool skippable;

  /// 完成形になった時に 1 回だけ呼ぶ（飛ばした時も 1 回だけ）。アプリの準備がまだなら、完成形のまま待つ
  final VoidCallback? onFinish;
  const RhetoricLaunchMotion({
    super.key,
    this.timeline = RILaunchTokens.short,
    this.saver = false,
    this.theme,
    this.skip = false,
    this.skippable = true,
    this.onFinish,
  });
  @override
  State<RhetoricLaunchMotion> createState() => _RhetoricLaunchMotionState();
}

class _RhetoricLaunchMotionState extends State<RhetoricLaunchMotion> with SingleTickerProviderStateMixin {
  late final Ticker _ticker;
  double _t = 0;
  bool _finished = false;
  bool _started = false;

  double get _end => widget.timeline.completeAt;

  @override
  void initState() {
    super.initState();
    _ticker = createTicker((d) {
      final t = d.inMicroseconds / 1e6;
      if (t >= _end) {
        _finish();
      } else {
        setState(() => _t = t);
      }
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_started) return;
    _started = true;
    final skips = widget.saver || widget.skip || MediaQuery.disableAnimationsOf(context);
    if (skips) {
      _t = _end;
      WidgetsBinding.instance.addPostFrameCallback((_) => _finish());
    } else {
      _ticker.start();
    }
  }

  @override
  void didUpdateWidget(RhetoricLaunchMotion old) {
    super.didUpdateWidget(old);
    if (widget.skip && !old.skip) _finish();
  }

  void _finish() {
    if (_finished) return;
    _finished = true;
    if (_ticker.isActive) _ticker.stop();
    if (mounted) setState(() => _t = _end);
    widget.onFinish?.call();
  }

  @override
  void dispose() {
    _ticker.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = widget.theme ?? (MediaQuery.platformBrightnessOf(context) == Brightness.dark ? 'dark' : 'light');
    final frame = RhetoricLaunchFrame(t: _t, theme: theme, timeline: widget.timeline);
    if (!widget.skippable) return frame;
    return GestureDetector(behavior: HitTestBehavior.opaque, onTap: _finish, child: frame);
  }
}

/// 起動画面（独自の演出が無いアプリ。LAUNCH-MOTION.md §4）。本画面の上に重ねて置く。
/// 短縮版を流し、完成して isReady も true になったら holdAfter（0.4）秒止め、fadeOut（0.3）秒で溶けるように消えて onDismiss を呼ぶ。
/// isReady が false の間は完成形のまま待つ。演出中のタップで完成形へ飛ぶ。動きを減らす設定・「省」では最初から完成形（止める・溶けるは同じ）
class RhetoricLaunchScreen extends StatefulWidget {
  final bool isReady;
  final bool saver;
  final String? theme;
  final VoidCallback onDismiss;
  const RhetoricLaunchScreen({super.key, this.isReady = true, this.saver = false, this.theme, required this.onDismiss});
  @override
  State<RhetoricLaunchScreen> createState() => _RhetoricLaunchScreenState();
}

class _RhetoricLaunchScreenState extends State<RhetoricLaunchScreen> {
  bool _done = false, _leaving = false;
  double _opacity = 1;

  @override
  void didUpdateWidget(RhetoricLaunchScreen old) {
    super.didUpdateWidget(old);
    _leave();
  }

  Future<void> _leave() async {
    if (!_done || !widget.isReady || _leaving) return;
    _leaving = true;
    await Future<void>.delayed(Duration(milliseconds: (RILaunchTokens.holdAfter * 1000).round()));
    if (!mounted) return;
    setState(() => _opacity = 0);
    await Future<void>.delayed(Duration(milliseconds: (RILaunchTokens.fadeOut * 1000).round()));
    if (mounted) widget.onDismiss();
  }

  @override
  Widget build(BuildContext context) => IgnorePointer(
        ignoring: _leaving,
        child: AnimatedOpacity(
          opacity: _opacity,
          duration: Duration(milliseconds: (RILaunchTokens.fadeOut * 1000).round()),
          curve: Curves.linear,
          child: RhetoricLaunchMotion(
            saver: widget.saver,
            theme: widget.theme,
            onFinish: () {
              _done = true;
              _leave();
            },
          ),
        ),
      );
}
