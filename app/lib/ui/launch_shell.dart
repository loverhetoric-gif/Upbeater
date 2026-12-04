import 'package:flutter/material.dart';
import 'package:rhetoricism_launch_motion/rhetoric_launch_motion.dart';

import '../core/natural_tune.dart';
import '../natural_tune_service.dart';

/// 画面の切り替えの動きを付けない（動きを減らす設定・NATURAL TUNE. の「省」の時）
class _NoTransitionsBuilder extends PageTransitionsBuilder {
  const _NoTransitionsBuilder();

  @override
  Widget buildTransitions<T>(PageRoute<T> route, BuildContext context, Animation<double> animation,
          Animation<double> secondaryAnimation, Widget child) =>
      child;
}

const _noTransitions = PageTransitionsTheme(builders: {
  TargetPlatform.android: _NoTransitionsBuilder(),
  TargetPlatform.iOS: _NoTransitionsBuilder(),
  TargetPlatform.macOS: _NoTransitionsBuilder(),
  TargetPlatform.linux: _NoTransitionsBuilder(),
  TargetPlatform.windows: _NoTransitionsBuilder(),
  TargetPlatform.fuchsia: _NoTransitionsBuilder(),
});

/// MaterialApp.builder に渡す外枠。
/// ・動きを減らす設定か「省」の時は、画面の切り替えの動きを止める（PRINCIPLES 第2層 10・NATURAL-TUNE.md §2）
/// ・コールド起動の時だけ、本画面の上に RhetoricISM の起動画面（短縮版。LAUNCH-MOTION.md §4-1）を重ね、消えたら外す
class RhetoricShell extends StatefulWidget {
  const RhetoricShell({super.key, required this.child, this.showLaunch = true});
  final Widget child;

  /// 起動画面を出すか（試験で外すため）
  final bool showLaunch;

  @override
  State<RhetoricShell> createState() => _RhetoricShellState();
}

class _RhetoricShellState extends State<RhetoricShell> {
  // この State はアプリの処理が始まった時に 1 回だけ作られる。バックグラウンドからの復帰では作り直されないので、起動画面はコールド起動の時だけ出る
  late bool _launching = widget.showLaunch;

  @override
  Widget build(BuildContext context) {
    final reduce = reduceMotionOf(context);
    final theme = Theme.of(context);
    final body = reduce ? Theme(data: theme.copyWith(pageTransitionsTheme: _noTransitions), child: widget.child) : widget.child;
    if (!_launching) return body;
    return Stack(
      fit: StackFit.expand,
      children: [
        body,
        // 本画面の準備（読み込み）は runApp の前に済ませているので、isReady は最初から true
        RhetoricLaunchScreen(
          saver: NaturalTuneScope.levelOf(context) == TuneLevel.saver,
          onDismiss: () => setState(() => _launching = false),
        ),
      ],
    );
  }
}
