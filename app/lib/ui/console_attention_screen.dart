import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import '../core/timeline_models.dart';
import 'console_common.dart';
import 'theme.dart';

/// 要対応：人の判断が要る失敗の残り（設定から開く）
class ConsoleAttentionScreen extends StatefulWidget {
  const ConsoleAttentionScreen({super.key, required this.service});
  final ConsoleService service;

  @override
  State<ConsoleAttentionScreen> createState() => _ConsoleAttentionScreenState();
}

class _ConsoleAttentionScreenState extends State<ConsoleAttentionScreen> with Loadable {
  List<OperationItem> _items = [];
  int _total = 0;

  @override
  void initState() {
    super.initState();
    _reload();
  }

  Future<void> _reload() => load(() async {
        if (!widget.service.configured) return;
        _items = await widget.service.fetchNeedsHuman(limit: 100);
        try {
          _total = await widget.service.fetchAttentionTotal();
        } catch (_) {
          _total = _items.length;
        }
      });

  /// 解決済みにして外す（消さない。Hub の reopen_operations で戻せる）
  Future<void> _resolve(OperationItem o) async {
    try {
      await widget.service.resolveOperation(o.id);
      setState(() {
        _items = _items.where((x) => x.id != o.id).toList();
        _total = _total > 0 ? _total - 1 : 0;
      });
    } catch (e) {
      if (mounted) ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text('外せませんでした：$e')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final now = DateTime.now();
    return Scaffold(
      appBar: AppBar(title: const Text('要対応')),
      body: LoadView(
        loading: loading && _items.isEmpty,
        error: _items.isEmpty ? loadError : null,
        configured: widget.service.configured,
        onRetry: _reload,
        child: ReadingColumn(onRefresh: _reload, children: [
          Text(
            _items.isEmpty
                ? '人の判断が要るものはありません'
                : _total > _items.length
                    ? '残り $_total 件のうち、新しい ${_items.length} 件です'
                    : '残り $_total 件です',
            style: t.textTheme.bodyMedium,
          ),
          for (final o in _items)
            DecoratedBox(
              decoration: BoxDecoration(border: Border(bottom: BorderSide(color: t.rule))),
              child: Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${repoDisplayName(o.repo)}　${operationTitle(o)}', style: t.textTheme.bodyLarge),
                  if (o.reason != null && o.reason!.isNotEmpty) Text(o.reason!, style: t.textTheme.bodyMedium),
                  Text(
                    [if (o.createdAt != null) whenLabel(o.createdAt!, now), if (operationDetailLine(o).isNotEmpty) operationDetailLine(o), if (_count(o) > 1) '${_count(o)} 回'].join('　'),
                    style: t.textTheme.bodySmall!.copyWith(color: t.muted),
                  ),
                  LineButton(label: '解決済みにする', onPressed: () => _resolve(o)),
                ]),
              ),
            ),
        ]),
      ),
    );
  }

  /// 束ねた件数（同じ原因の重複）
  int _count(OperationItem o) => o.detail['count'] is num ? (o.detail['count'] as num).toInt() : 1;
}
