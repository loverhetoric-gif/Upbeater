import 'dart:async';

import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import '../core/timeline_models.dart';
import 'app_badge.dart';
import 'console_common.dart';
import 'run_actions.dart';

/// 1 件の実行の経過：アイコンと状態 → 時刻つきの経過 → 失敗した理由 → 該当のログ → 全文
class RunScreen extends StatefulWidget {
  const RunScreen({super.key, required this.service, required this.runId, this.item, this.actions});
  final ConsoleService service;
  final String runId;

  /// 一覧で読めている行（通知から開いた時など、まだ無い時は null）
  final TimelineItem? item;

  /// やり直す・繰り上げる・取り消す。null なら操作を出さない
  final RunActions? actions;

  @override
  State<RunScreen> createState() => _RunScreenState();
}

class _RunScreenState extends State<RunScreen> with Loadable {
  RunProgress? _p;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    _timer?.cancel();
    await load(() async => _p = await widget.service.fetchProgress(widget.runId));
    // 動いている間だけ、10 秒おきに読み直す
    _timer?.cancel();
    if (mounted && _p?.completed == false) _timer = Timer(const Duration(seconds: 10), () => unawaited(_load()));
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('経過')),
        body: SafeArea(
          top: false,
          child: LoadView(
            loading: _p == null && widget.item == null && loading,
            error: _p == null ? loadError : null,
            configured: true,
            onRetry: _load,
            child: LayoutBuilder(builder: (context, c) {
              final side = c.maxWidth > 792 ? (c.maxWidth - 760) / 2 : 16.0;
              return ListView(padding: EdgeInsets.fromLTRB(side, 16, side, 24), children: _children(context));
            }),
          ),
        ),
      );

  List<Widget> _children(BuildContext context) {
    final t = Theme.of(context);
    final p = _p;
    // 読めた分が今の状態。まだの間だけ、開いた時の行を使う
    final item = p?.item ?? (p == null ? widget.item : null);
    final failure = p?.failure ?? item?.failure;
    final jobs = p?.jobs ?? const <JobRef>[];
    final buttons = item == null
        ? null
        : item.state == ItemState.waiting
            ? widget.actions?.waitButtons(item.runId, top: item.top)
            : item.state == ItemState.failed && item.resolved == null
                ? widget.actions?.retryButtons(item.runId)
                : null;
    return [
      _header(context, item, p?.run),
      if (buttons != null) Padding(padding: const EdgeInsets.only(top: 12), child: buttons),
      if (p == null) const Padding(padding: EdgeInsets.all(24), child: Center(child: CircularProgressIndicator())),
      if (failure != null) _section(context, '失敗した理由', [for (final (label, text) in _reasons(failure, item?.resolved)) _row(context, label, text)]),
      if (p != null)
        _section(context, '経過', [
          for (final e in p.events)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Icon(e.failed ? Icons.error : Icons.radio_button_unchecked, size: 18, color: toneColor(e.failed ? 'error' : 'neutral', t.colorScheme)),
                const SizedBox(width: 10),
                Expanded(child: Text(e.text, style: t.textTheme.bodyMedium)),
                const SizedBox(width: 8),
                Text(clockOf(e.at), style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant, fontFeatures: const [FontFeature.tabularFigures()])),
              ]),
            ),
          if (p.skipped != null)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Icon(Icons.skip_next, size: 18, color: t.colorScheme.outline),
                const SizedBox(width: 10),
                Expanded(child: Text(p.skipped!, style: t.textTheme.bodyMedium?.copyWith(color: t.colorScheme.onSurfaceVariant))),
              ]),
            ),
        ]),
      if (failure != null && failure.log.isNotEmpty) _section(context, '該当のログ', [LogLines(failure.log)]),
      for (final j in jobs)
        if (failure == null || failure.jobId == null || j.jobId == failure.jobId || jobs.length == 1)
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => FullLogScreen(service: widget.service, jobId: j.jobId))),
              icon: const Icon(Icons.terminal),
              label: Text(jobs.length > 1 ? 'ログの全文を見る（${j.name}）' : 'ログの全文を見る'),
            ),
          ),
    ];
  }

  static List<(String, String)> _reasons(FailureInfo f, String? resolved) => [
        ('原因', f.cause.join('\n')),
        for (final o in f.others) ('ほか', o),
        ('影響', f.impact),
        if (f.relation != null) ('前回', f.relation!),
        ('次', resolved ?? f.next),
      ];

  Widget _header(BuildContext context, TimelineItem? item, RunItem? run) {
    final t = Theme.of(context);
    final repo = item?.repo ?? run?.repo;
    final st = item != null
        ? RunStatusStyle.ofItem(item)
        // 送らずに終わった実行を「成功」と書かない
        : run?.skipped ?? false
            ? const RunStatusStyle('見送り', Icons.skip_next, 'neutral')
            : RunStatusStyle.of(run?.status ?? '', run?.conclusion);
    final at = item == null ? run?.updatedAt : (item.state == ItemState.running ? item.startedAt : null) ?? item.at;
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            AppBadge(repo: repo, size: 48),
            const SizedBox(width: 12),
            Expanded(child: Text(item?.app ?? repoDisplayName(repo), style: t.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w800), maxLines: 2, overflow: TextOverflow.ellipsis)),
            StatusChip(label: st.label, icon: st.icon, tone: st.tone),
          ]),
          const SizedBox(height: 14),
          if (item != null) Text(item.text, style: t.textTheme.titleMedium),
          const SizedBox(height: 6),
          if (item?.change != null) _row(context, '変更', item!.change!),
          _row(context, '時刻', whenLabel(at, DateTime.now())),
          if (item?.note != null) _row(context, '今', item!.note!),
          if (run != null) ...[
            _row(context, 'ワークフロー', run.workflow.split('/').last),
            _row(context, 'きっかけ', runEventLabel(run.event)),
            _row(context, 'ブランチ', run.branch),
          ],
        ]),
      ),
    );
  }

  Widget _section(BuildContext context, String title, List<Widget> children) {
    final t = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 20),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Text(title, style: t.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        Card(child: Padding(padding: const EdgeInsets.all(14), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children))),
      ]),
    );
  }

  Widget _row(BuildContext context, String label, String value) {
    final t = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 2),
      child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
        SizedBox(width: 84, child: Text(label, style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant))),
        Expanded(child: Text(value, style: t.textTheme.bodyMedium)),
      ]),
    );
  }
}

/// ログの行。長い行は横に送って読む
class LogLines extends StatelessWidget {
  const LogLines(this.lines, {super.key});
  final List<String> lines;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: SelectableText(lines.join('\n'), style: const TextStyle(fontFamily: 'Menlo', fontFamilyFallback: ['monospace'], fontSize: 11, height: 1.5)),
      );
}

/// ログの全文
class FullLogScreen extends StatefulWidget {
  const FullLogScreen({super.key, required this.service, required this.jobId});
  final ConsoleService service;
  final String jobId;

  @override
  State<FullLogScreen> createState() => _FullLogScreenState();
}

class _FullLogScreenState extends State<FullLogScreen> with Loadable {
  List<String> _lines = const [];

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() => load(() async => _lines = (await widget.service.fetchLogs(widget.jobId, lines: 2000)).split('\n'));

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('ログの全文')),
        body: LoadView(
          loading: loading && _lines.isEmpty,
          error: loadError,
          configured: true,
          onRetry: _load,
          // 終わりの方に原因があるので、下から読み始める
          child: SafeArea(child: SingleChildScrollView(reverse: true, padding: const EdgeInsets.all(16), child: Align(alignment: Alignment.topLeft, child: LogLines(_lines)))),
        ),
      );
}
