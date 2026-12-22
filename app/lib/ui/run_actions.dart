import 'package:flutter/material.dart';

/// 実行への操作（やり直す・最優先・取り消す）。カード・その他の実行・経過で同じ物を使う
class RunActions {
  const RunActions({required this.busy, required this.retry, required this.promote, required this.cancel});

  /// 操作の途中（二度押しを防ぐ）
  final bool busy;
  final void Function(String runId, {required bool top}) retry;
  final void Function(String runId) promote;
  final void Function(String runId) cancel;

  /// 失敗した実行に出す操作
  Widget retryButtons(String runId) => Wrap(spacing: 8, runSpacing: 8, children: [
        FilledButton.tonalIcon(style: _size, onPressed: busy ? null : () => retry(runId, top: false), icon: const Icon(Icons.replay, size: 18), label: const Text('やり直す')),
        OutlinedButton.icon(style: _size, onPressed: busy ? null : () => retry(runId, top: true), icon: const Icon(Icons.bolt, size: 18), label: const Text('最優先')),
      ]);

  /// まだ始まっていない実行に出す操作
  Widget waitButtons(String runId, {required bool top}) => Wrap(spacing: 8, runSpacing: 8, children: [
        if (!top) FilledButton.tonalIcon(style: _size, onPressed: busy ? null : () => promote(runId), icon: const Icon(Icons.bolt, size: 18), label: const Text('最優先にする')),
        OutlinedButton.icon(style: _size, onPressed: busy ? null : () => cancel(runId), icon: const Icon(Icons.cancel_outlined, size: 18), label: const Text('取り消す')),
      ]);

  static const _size = ButtonStyle(minimumSize: WidgetStatePropertyAll(Size(0, 44)), tapTargetSize: MaterialTapTargetSize.shrinkWrap);
}
