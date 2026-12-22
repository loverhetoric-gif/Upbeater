import 'package:flutter/material.dart';

import '../core/timeline_models.dart';
import 'app_badge.dart';

/// 送ると決めた中身
class SendChoice {
  const SendChoice({required this.repo, required this.top, this.files});
  final String repo;
  final bool top;
  final List<String>? files;
}

/// 「公開する」「TestFlight へ送る」を押した後：アプリを選ぶ → 順番に送る・最優先で送る。
/// [repo] で絞り込んでいる時は、アプリの選択を省く
Future<SendChoice?> showSendSheet(BuildContext context, {required SendKind kind, required List<TimelineApp> apps, String? repo}) => showModalBottomSheet<SendChoice>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      constraints: const BoxConstraints(maxWidth: 620),
      builder: (_) => _SendSheet(kind: kind, apps: [for (final a in apps) if (a.of(kind) != null) a], repo: repo),
    );

class _SendSheet extends StatefulWidget {
  const _SendSheet({required this.kind, required this.apps, this.repo});
  final SendKind kind;
  final List<TimelineApp> apps;
  final String? repo;

  @override
  State<_SendSheet> createState() => _SendSheetState();
}

class _SendSheetState extends State<_SendSheet> {
  TimelineApp? _app;
  Set<String> _files = {};

  @override
  void initState() {
    super.initState();
    for (final a in widget.apps) {
      if (a.repo == widget.repo) _choose(a);
    }
  }

  void _choose(TimelineApp a) {
    final files = [for (final f in a.of(widget.kind)!.files) if (f.blocked == null) f];
    _app = a;
    _files = {for (final f in files) if (f.selected || files.length == 1) f.file};
  }

  String _last(SendTargetInfo i) => i.lastAt == null ? '送った記録がありません' : '最後は ${whenLabel(i.lastAt, DateTime.now())}';

  String _summary(SendTargetInfo i) {
    final blocked = i.files.isNotEmpty && i.files.every((f) => f.blocked != null) ? i.files.first.blocked : null;
    if (blocked != null) return blocked;
    final what = i.unsent > 0 ? '出していない変更 ${i.unsent} 件' : i.note;
    return [?what, if (what != _last(i)) _last(i)].join('・');
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final app = _app;
    final what = widget.kind == SendKind.deploy ? '公開' : 'TestFlight';
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
          Row(children: [
            if (app != null) ...[AppBadge(repo: app.repo, size: 38), const SizedBox(width: 12)],
            Expanded(child: Text(app == null ? widget.kind.action : '${app.app} を${widget.kind == SendKind.deploy ? '' : ' '}${widget.kind.action}', style: t.textTheme.titleMedium)),
            IconButton(onPressed: () => Navigator.of(context).pop(), tooltip: '閉じる', icon: const Icon(Icons.close)),
          ]),
          const SizedBox(height: 8),
          if (app != null)
            ..._confirm(t, app)
          // 絞っている時は、ほかのアプリを出さない（違うアプリを送らないため）
          else if (widget.repo != null || widget.apps.isEmpty)
            Padding(padding: const EdgeInsets.symmetric(vertical: 20), child: Text(widget.repo == null ? '$what の定義があるアプリがありません' : 'このアプリには $what の定義がありません'))
          else
            for (final a in widget.apps)
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: AppBadge(repo: a.repo, size: 38),
                title: Text(a.app),
                subtitle: Text(_summary(a.of(widget.kind)!)),
                trailing: const Icon(Icons.chevron_right),
                enabled: a.of(widget.kind)!.files.any((f) => f.blocked == null),
                onTap: () => setState(() => _choose(a)),
              ),
        ]),
      ),
    );
  }

  List<Widget> _confirm(ThemeData t, TimelineApp app) {
    final i = app.of(widget.kind)!;
    final more = i.unsent - i.changes.length;
    final sub = t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant);
    void send(bool top) => Navigator.of(context).pop(SendChoice(repo: app.repo, top: top, files: i.files.length > 1 ? [for (final f in i.files) if (_files.contains(f.file)) f.file] : null));
    return [
      Text(_last(i), style: sub),
      const SizedBox(height: 8),
      Text(i.changes.isEmpty ? i.note ?? 'main の最新を送ります' : '出していない変更 ${i.unsent} 件', style: t.textTheme.bodyMedium),
      for (final c in i.changes) Padding(padding: const EdgeInsets.only(top: 6, left: 12), child: Text('・$c', style: t.textTheme.bodyMedium)),
      if (more > 0 && i.changes.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 6, left: 12), child: Text('ほか $more 件', style: sub)),
      if (i.files.length == 1 && i.files.first.blocked != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(i.files.first.blocked!, style: TextStyle(color: t.colorScheme.error))),
      if (i.files.length > 1) ...[
        const SizedBox(height: 14),
        Text('送る物', style: t.textTheme.titleSmall),
        for (final f in i.files)
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            title: Text(f.name),
            subtitle: f.blocked == null ? null : Text(f.blocked!),
            value: _files.contains(f.file),
            onChanged: f.blocked != null ? null : (v) => setState(() => v == true ? _files.add(f.file) : _files.remove(f.file)),
          ),
      ],
      const SizedBox(height: 20),
      Row(children: [
        Expanded(child: OutlinedButton.icon(style: OutlinedButton.styleFrom(minimumSize: const Size(0, 48)), onPressed: _files.isEmpty ? null : () => send(false), icon: const Icon(Icons.schedule, size: 18), label: const Text('順番に送る'))),
        const SizedBox(width: 10),
        Expanded(child: FilledButton.icon(onPressed: _files.isEmpty ? null : () => send(true), icon: const Icon(Icons.bolt, size: 18), label: const Text('最優先で送る'))),
      ]),
    ];
  }
}
