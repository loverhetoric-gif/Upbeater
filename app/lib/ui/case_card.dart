import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../core/case_logic.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import 'app_badge.dart';

/// 案件カード：見出し（アプリ・題名・PR 番号・枝）と、5 段のメーター（プッシュ → PR → マージ → 公開 → TestFlight）。
/// 失敗の段を押すと理由を出す。実行のある段は「実行の詳細」へ進める
class CaseCard extends StatelessWidget {
  const CaseCard({super.key, required this.item, this.onOpenRun, this.now});
  final CaseItem item;

  /// 段の実行（run_id）を開く。null なら詳細へは進めない
  final void Function(String runId)? onOpenRun;

  /// 試験用の現在時刻
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final scheme = t.colorScheme;
    final failed = item.hasFailure;
    final band = failed ? toneColor('error', scheme) : (item.isRunning ? toneColor('busy', scheme) : null);
    final subtitle = caseSubtitle(item);
    return Card(
      clipBehavior: Clip.antiAlias,
      child: IntrinsicHeight(
        child: Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Container(width: 4, color: band ?? Colors.transparent),
          Expanded(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 14, 14, 12),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  AppBadge(repo: item.repo, size: 38),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                      Text(repoDisplayName(item.repo), style: t.textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant, letterSpacing: 0.4), overflow: TextOverflow.ellipsis),
                      const SizedBox(height: 2),
                      Text(caseTitle(item), style: t.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600), maxLines: 2, overflow: TextOverflow.ellipsis),
                      if (subtitle.isNotEmpty) ...[
                        const SizedBox(height: 2),
                        Text(subtitle, style: t.textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant), maxLines: 1, overflow: TextOverflow.ellipsis),
                      ],
                    ]),
                  ),
                  const SizedBox(width: 8),
                  Text(formatRelative(item.updatedAt, now: now), style: t.textTheme.bodySmall?.copyWith(color: scheme.onSurfaceVariant)),
                ]),
                const SizedBox(height: 14),
                CaseMeter(stages: item.stages, now: now, onTapStage: (s) => _showStage(context, s)),
              ]),
            ),
          ),
        ]),
      ),
    );
  }

  void _showStage(BuildContext context, CaseStage s) {
    final hasDetail = (s.reason?.isNotEmpty ?? false) || s.runId != null;
    if (!hasDetail) return;
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (ctx) {
        final t = Theme.of(ctx);
        final color = toneColor(caseStateTone(s.state), t.colorScheme);
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Icon(_iconOf(s.state), color: color, size: 20),
                const SizedBox(width: 8),
                Text('${caseStageLabel(s.key)}：${caseStateLabel(s.state)}', style: t.textTheme.titleMedium?.copyWith(color: color)),
              ]),
              const SizedBox(height: 4),
              Text('${repoDisplayName(item.repo)}・${caseTitle(item)}', style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant)),
              if (s.reason != null && s.reason!.isNotEmpty) ...[
                const SizedBox(height: 14),
                SelectableText(s.reason!, style: t.textTheme.bodyMedium),
              ],
              if (s.runId != null && onOpenRun != null) ...[
                const SizedBox(height: 16),
                FilledButton.tonalIcon(
                  onPressed: () {
                    Navigator.of(ctx).pop();
                    onOpenRun!(s.runId!);
                  },
                  icon: const Icon(Icons.article_outlined),
                  label: const Text('実行の詳細を見る'),
                ),
              ],
            ]),
          ),
        );
      },
    );
  }
}

IconData _iconOf(String state) => switch (state) {
      'done' => Icons.check_circle,
      'running' => Icons.timelapse,
      'failed' => Icons.error,
      'na' => Icons.remove_circle_outline,
      _ => Icons.radio_button_unchecked,
    };

/// 5 段のメーター。段は横に並び、間を線でつなぐ（済の段のあとは色付きの線）。
/// 幅が狭い端末でも 5 段が 1 行に収まるよう、各段は同じ幅に分ける
class CaseMeter extends StatelessWidget {
  const CaseMeter({super.key, required this.stages, this.onTapStage, this.now});
  final List<CaseStage> stages;
  final void Function(CaseStage)? onTapStage;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final byKey = {for (final s in stages) s.key: s};
    final ordered = [for (final k in caseStageKeys) byKey[k] ?? CaseStage(key: k, state: 'waiting')];
    final scheme = Theme.of(context).colorScheme;
    return Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (var i = 0; i < ordered.length; i++)
        Expanded(
          child: _StageCell(
            stage: ordered[i],
            leftLine: i == 0 ? null : _lineColor(ordered[i - 1], scheme),
            rightLine: i == ordered.length - 1 ? null : _lineColor(ordered[i], scheme),
            onTap: onTapStage,
            now: now,
          ),
        ),
    ]);
  }

  Color _lineColor(CaseStage s, ColorScheme scheme) => s.state == 'done' ? toneColor('ok', scheme).withValues(alpha: 0.7) : scheme.outlineVariant;
}

class _StageCell extends StatelessWidget {
  const _StageCell({required this.stage, required this.leftLine, required this.rightLine, required this.onTap, required this.now});
  final CaseStage stage;
  final Color? leftLine;
  final Color? rightLine;
  final void Function(CaseStage)? onTap;
  final DateTime? now;

  static const double dot = 26;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final scheme = t.colorScheme;
    final color = toneColor(caseStateTone(stage.state), scheme);
    final tappable = onTap != null && ((stage.reason?.isNotEmpty ?? false) || stage.runId != null);
    final caption = caseStageCaption(stage, now: now);
    final cell = Column(children: [
      SizedBox(
        height: dot,
        child: Row(children: [
          Expanded(child: leftLine == null ? const SizedBox() : Container(height: 2, color: leftLine)),
          Semantics(
            label: '${caseStageLabel(stage.key)} ${caseStateLabel(stage.state)}',
            child: SizedBox(width: dot, height: dot, child: CustomPaint(painter: StageDotPainter(state: stage.state, color: color, outline: scheme.outline, background: scheme.surfaceContainerLowest))),
          ),
          Expanded(child: rightLine == null ? const SizedBox() : Container(height: 2, color: rightLine)),
        ]),
      ),
      const SizedBox(height: 6),
      Text(caseStageLabel(stage.key), maxLines: 1, overflow: TextOverflow.ellipsis, textAlign: TextAlign.center, style: t.textTheme.labelSmall?.copyWith(color: scheme.onSurface, letterSpacing: 0.2)),
      const SizedBox(height: 1),
      Text(
        caption,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        textAlign: TextAlign.center,
        style: t.textTheme.labelSmall?.copyWith(color: stage.state == 'waiting' || stage.state == 'na' ? scheme.onSurfaceVariant : color, fontSize: 10.5, fontFeatures: const [FontFeature.tabularFigures()]),
      ),
    ]);
    if (!tappable) return cell;
    return InkWell(borderRadius: BorderRadius.circular(10), onTap: () => onTap!(stage), child: Padding(padding: const EdgeInsets.symmetric(vertical: 2), child: cell));
  }
}

/// 段の丸：済＝塗り＋チェック、実行中＝半円（右半分を塗る）、失敗＝赤の塗り＋「!」、待ち＝白抜き、対象外＝灰の斜線
class StageDotPainter extends CustomPainter {
  StageDotPainter({required this.state, required this.color, required this.outline, required this.background});
  final String state;
  final Color color;
  final Color outline;
  final Color background;

  @override
  void paint(Canvas canvas, Size size) {
    final c = size.center(Offset.zero);
    final r = size.shortestSide / 2 - 1.5;
    final fill = Paint()..style = PaintingStyle.fill;
    final stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6;
    canvas.drawCircle(c, r, fill..color = background);
    switch (state) {
      case 'done':
        canvas.drawCircle(c, r, fill..color = color);
        _check(canvas, c, r, background);
      case 'running':
        canvas.drawCircle(c, r, stroke..color = color);
        canvas.drawArc(Rect.fromCircle(center: c, radius: r - 3), -math.pi / 2, math.pi, true, fill..color = color);
      case 'failed':
        canvas.drawCircle(c, r, fill..color = color);
        final p = Paint()
          ..color = background
          ..strokeWidth = 2.2
          ..strokeCap = StrokeCap.round;
        canvas.drawLine(c.translate(0, -r * 0.45), c.translate(0, r * 0.12), p);
        canvas.drawCircle(c.translate(0, r * 0.42), 1.4, Paint()..color = background);
      case 'na':
        final grey = outline.withValues(alpha: 0.55);
        canvas.save();
        canvas.clipPath(Path()..addOval(Rect.fromCircle(center: c, radius: r)));
        final p = Paint()
          ..color = grey
          ..strokeWidth = 1.2;
        for (var x = -2 * r; x <= 2 * r; x += 4.5) {
          canvas.drawLine(Offset(c.dx + x - r, c.dy + r), Offset(c.dx + x + r, c.dy - r), p);
        }
        canvas.restore();
        canvas.drawCircle(c, r, stroke..color = grey);
      default:
        canvas.drawCircle(c, r, stroke..color = outline);
    }
  }

  void _check(Canvas canvas, Offset c, double r, Color col) {
    final p = Paint()
      ..color = col
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2.2
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final path = Path()
      ..moveTo(c.dx - r * 0.45, c.dy + r * 0.02)
      ..lineTo(c.dx - r * 0.1, c.dy + r * 0.36)
      ..lineTo(c.dx + r * 0.5, c.dy - r * 0.34);
    canvas.drawPath(path, p);
  }

  @override
  bool shouldRepaint(StageDotPainter old) => old.state != state || old.color != color || old.outline != outline || old.background != background;
}
