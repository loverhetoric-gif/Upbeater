import 'package:flutter/material.dart';

import '../core/timeline_models.dart';
import 'console_common.dart';
import 'theme.dart';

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

  String _last(SendTargetInfo i) => i.lastAt == null ? '送った記録がありません' : '最後は ${whenLabel(i.lastAt!, DateTime.now())}';

  String _summary(SendTargetInfo i) {
    final blocked = i.files.isNotEmpty && i.files.every((f) => f.blocked != null) ? i.files.first.blocked : null;
    if (blocked != null) return blocked;
    final what = i.unsent > 0 ? '出していない変更 ${i.unsent} 件' : i.note;
    return [?what, if (what != _last(i)) _last(i)].join('　');
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final app = _app;
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(Space.l, Space.l, Space.l, Space.m),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
          Row(children: [
            Expanded(child: Text(app == null ? widget.kind.action : '${app.app} を${widget.kind == SendKind.deploy ? '' : ' '}${widget.kind.action}', style: t.textTheme.titleLarge!.copyWith(fontSize: 20))),
            IconButton(onPressed: () => Navigator.of(context).pop(), tooltip: '閉じる', icon: const Icon(Icons.close, size: 22)),
          ]),
          const SizedBox(height: Space.s),
          Divider(height: 1, color: t.rule),
          if (app == null) ...[
            // 絞っている時は、ほかのアプリを出さない（違うアプリを送らないため）
            if (widget.repo != null || widget.apps.isEmpty) Padding(padding: const EdgeInsets.symmetric(vertical: Space.l), child: Text(widget.repo == null ? '${widget.kind == SendKind.deploy ? '公開' : 'TestFlight '}の定義があるアプリがありません' : 'このアプリには${widget.kind == SendKind.deploy ? '公開' : ' TestFlight '}の定義がありません'))
            else for (final a in widget.apps)
              LinkLine(
                title: a.app,
                sub: _summary(a.of(widget.kind)!),
                onTap: a.of(widget.kind)!.files.any((f) => f.blocked == null) ? () => setState(() => _choose(a)) : null,
              ),
          ] else
            ..._confirm(t, app),
        ]),
      ),
    );
  }

  List<Widget> _confirm(ThemeData t, TimelineApp app) {
    final i = app.of(widget.kind)!;
    final more = i.unsent - i.changes.length;
    void send(bool top) => Navigator.of(context).pop(SendChoice(repo: app.repo, top: top, files: i.files.length > 1 ? [for (final f in i.files) if (_files.contains(f.file)) f.file] : null));
    return [
      const SizedBox(height: Space.m),
      Text(_last(i), style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
      const SizedBox(height: Space.s),
      if (i.changes.isEmpty) Text(i.note ?? 'main の最新を送ります', style: t.textTheme.bodyMedium) else Text('出していない変更 ${i.unsent} 件', style: t.textTheme.bodyMedium),
      for (final c in i.changes) Padding(padding: const EdgeInsets.only(top: 6, left: Space.m), child: Text(c, style: t.textTheme.bodyMedium)),
      if (more > 0 && i.changes.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 6, left: Space.m), child: Text('ほか $more 件', style: t.textTheme.bodyMedium!.copyWith(color: t.muted))),
      if (i.files.length == 1 && i.files.first.blocked != null) Padding(padding: const EdgeInsets.only(top: Space.s), child: Text(i.files.first.blocked!, style: t.textTheme.bodyMedium)),
      if (i.files.length > 1) ...[
        const SectionLine('送る物'),
        for (final f in i.files)
          CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            title: Text(f.name, style: t.textTheme.bodyMedium),
            subtitle: f.blocked == null ? null : Text(f.blocked!, style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
            value: _files.contains(f.file),
            onChanged: f.blocked != null ? null : (v) => setState(() => v == true ? _files.add(f.file) : _files.remove(f.file)),
          ),
      ],
      const SizedBox(height: Space.l),
      Divider(height: 1, color: t.rule),
      SendButtons(
        left: '順番に送る',
        right: '最優先で送る',
        rightUrgent: true,
        onLeft: _files.isEmpty ? null : () => send(false),
        onRight: _files.isEmpty ? null : () => send(true),
      ),
    ];
  }
}

/// 横に並べた 2 つの操作。間は罫線 1 本
class SendButtons extends StatelessWidget {
  const SendButtons({super.key, required this.left, required this.right, required this.onLeft, required this.onRight, this.rightUrgent = false});
  final String left;
  final String right;
  final VoidCallback? onLeft;
  final VoidCallback? onRight;
  final bool rightUrgent;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    Widget button(String label, VoidCallback? onTap, bool urgent) => Expanded(
          child: TextButton(
            onPressed: onTap,
            style: TextButton.styleFrom(minimumSize: const Size(0, 56), padding: const EdgeInsets.symmetric(horizontal: Space.s, vertical: Space.s)),
            child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
              if (urgent) Padding(padding: const EdgeInsets.only(right: Space.s), child: SizedBox(width: 7, height: 7, child: DecoratedBox(decoration: BoxDecoration(color: t.alertMark, shape: BoxShape.circle)))),
              Flexible(child: Text(label, textAlign: TextAlign.center, style: t.textTheme.labelLarge!.copyWith(fontSize: 16, fontWeight: FontWeight.w500, color: onTap == null ? t.muted : null))),
            ]),
          ),
        );
    return IntrinsicHeight(child: Row(children: [button(left, onLeft, false), VerticalDivider(width: 1, indent: 12, endIndent: 12, color: t.rule), button(right, onRight, rightUrgent)]));
  }
}
