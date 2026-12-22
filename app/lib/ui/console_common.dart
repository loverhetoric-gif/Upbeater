import 'package:flutter/material.dart';

import '../core/timeline_models.dart';
import 'theme.dart';

/// 画面の共通の部品。箱で囲まず、罫線と余白だけで分ける

/// 広い画面（左に時系列・右に経過）にする幅（RhetoricISM の tokens：expanded）
const kWideWidth = 1000.0;

/// 左の列（時刻・見出し）の幅
const kGutter = 66.0;

/// 左に時刻か見出し、右に文を置く 1 行。すべての行をこの形にそろえる
class TimeLine extends StatelessWidget {
  const TimeLine({super.key, required this.lead, required this.child, this.mark, this.label = false, this.padding = EdgeInsets.zero});

  /// 左の列（時刻「18:25」・見出し「原因」）
  final String lead;

  /// 左の列が見出しか（時刻なら false）
  final bool label;

  /// 左の列と文の間に置く点の色。無ければ点を出さない
  final Color? mark;
  final Widget child;
  final EdgeInsets padding;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final style = label
        ? t.textTheme.labelMedium!.copyWith(color: t.muted, height: 2.0)
        : t.textTheme.bodyMedium!.copyWith(color: t.muted, height: 1.65, fontFeatures: const [FontFeature.tabularFigures()]);
    // 文字を大きくした端末では、左の列も広げる
    final w = MediaQuery.textScalerOf(context).scale(kGutter).clamp(kGutter, 124.0);
    return Padding(
      padding: padding,
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(width: w - 18, child: Text(lead, style: style, maxLines: 1, softWrap: false, overflow: TextOverflow.visible)),
        SizedBox(
          width: 18,
          child: mark == null
              ? null
              : Padding(
                  padding: const EdgeInsets.only(top: 9),
                  child: Align(alignment: Alignment.topLeft, child: SizedBox(width: 7, height: 7, child: DecoratedBox(decoration: BoxDecoration(color: mark, shape: BoxShape.circle)))),
                ),
        ),
        Expanded(child: child),
      ]),
    );
  }
}

/// 区切りの見出し（これから・いま・日付）と罫線
class SectionLine extends StatelessWidget {
  const SectionLine(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: Space.l, bottom: Space.s),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        Semantics(header: true, child: Text(text, style: t.textTheme.bodySmall!.copyWith(color: t.muted, letterSpacing: 0.6))),
        const SizedBox(height: Space.s),
        Divider(height: 1, color: t.rule),
      ]),
    );
  }
}

/// 文字だけのボタン（下線）。urgent は最優先の操作で、前に朱の点を置く
class LineButton extends StatelessWidget {
  const LineButton({super.key, required this.label, required this.onPressed, this.urgent = false});
  final String label;
  final VoidCallback? onPressed;
  final bool urgent;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return TextButton(
      onPressed: onPressed,
      style: TextButton.styleFrom(padding: const EdgeInsets.only(right: Space.m), alignment: Alignment.centerLeft),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        if (urgent) ...[SizedBox(width: 7, height: 7, child: DecoratedBox(decoration: BoxDecoration(color: t.alertMark, shape: BoxShape.circle))), const SizedBox(width: Space.s)],
        Flexible(
          child: DecoratedBox(
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: t.colorScheme.outline))),
            child: Text(label),
          ),
        ),
      ]),
    );
  }
}

/// 押すと次の画面へ進む 1 行（設定・アプリの選択）
class LinkLine extends StatelessWidget {
  const LinkLine({super.key, required this.title, this.sub, required this.onTap});
  final String title;
  final String? sub;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return InkWell(
      onTap: onTap,
      child: DecoratedBox(
        decoration: BoxDecoration(border: Border(bottom: BorderSide(color: t.rule))),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 60),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Row(children: [
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
                  Text(title, style: t.textTheme.bodyLarge!.copyWith(color: onTap == null ? t.muted : null)),
                  if (sub != null) Text(sub!, style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
                ]),
              ),
              if (onTap != null) Icon(Icons.chevron_right, size: 20, color: t.muted),
            ]),
          ),
        ),
      ),
    );
  }
}

/// 失敗した理由・影響・前回・次。最初の画面と経過の画面で同じ物を出す
class FailureLines extends StatelessWidget {
  const FailureLines({super.key, required this.failure, this.resolved});
  final FailureInfo failure;
  final String? resolved;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    Widget line(String lead, String text) => TimeLine(lead: lead, label: true, padding: const EdgeInsets.only(top: 6), child: Text(text, style: t.textTheme.bodyMedium));
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      line('原因', failure.cause.join('\n')),
      for (final o in failure.others) line('ほか', o),
      line('影響', failure.impact),
      if (failure.relation != null) line('前回', failure.relation!),
      line('次', resolved ?? failure.next),
    ]);
  }
}

/// ログの抜粋。長い行は横に送って読む
class LogLines extends StatelessWidget {
  const LogLines(this.lines, {super.key});
  final List<String> lines;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: SelectableText(
        lines.join('\n'),
        style: t.textTheme.bodySmall!.copyWith(fontFamily: 'Menlo', fontFamilyFallback: const ['monospace'], fontSize: 12.5, height: 1.6),
      ),
    );
  }
}

/// 読み込み・失敗・未接続の表示
class LoadView extends StatelessWidget {
  const LoadView({super.key, required this.loading, required this.error, required this.configured, required this.onRetry, required this.child, this.onConnect});
  final bool loading;
  final String? error;
  final bool configured;
  final VoidCallback onRetry;
  final VoidCallback? onConnect;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    Widget message(String text, String? action, VoidCallback? onTap) => Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 460),
            child: Padding(
              padding: const EdgeInsets.all(Space.l),
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(text, style: t.textTheme.bodyMedium),
                if (action != null) LineButton(label: action, onPressed: onTap),
              ]),
            ),
          ),
        );
    if (!configured) return message('Hub につながっていません。Claude で発行した接続コードを、設定で入れてください。', onConnect == null ? null : '設定を開く', onConnect);
    if (loading) return message('読み込んでいます', null, null);
    if (error != null) return message(error!, 'もう一度読み込む', onRetry);
    return child;
  }
}

/// 一覧画面の状態（読み込みと失敗の保持）
mixin Loadable<T extends StatefulWidget> on State<T> {
  bool loading = true;
  String? loadError;

  Future<void> load(Future<void> Function() body) async {
    setState(() {
      loading = true;
      loadError = null;
    });
    try {
      await body();
    } catch (e) {
      if (mounted) setState(() => loadError = e.toString());
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }
}

/// 読める幅にそろえた 1 列の本文（設定などの画面）
class ReadingColumn extends StatelessWidget {
  const ReadingColumn({super.key, required this.children, this.onRefresh});
  final List<Widget> children;
  final Future<void> Function()? onRefresh;

  @override
  Widget build(BuildContext context) {
    final list = LayoutBuilder(builder: (context, c) {
      final side = c.maxWidth > 680 + Space.m * 2 ? (c.maxWidth - 680) / 2 : Space.m;
      return ListView(physics: const AlwaysScrollableScrollPhysics(), padding: EdgeInsets.fromLTRB(side, Space.s, side, Space.xl), children: children);
    });
    return SafeArea(top: false, child: onRefresh == null ? list : RefreshIndicator(onRefresh: onRefresh!, child: list));
  }
}
