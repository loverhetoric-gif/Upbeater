import 'dart:async';

import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/timeline_models.dart';
import 'console_common.dart';
import 'theme.dart';

/// 選んだ行の経過とログ。狭い画面では 1 枚の画面、広い画面では右の列に出す
class RunView extends StatefulWidget {
  const RunView({super.key, required this.service, required this.runId, this.item, this.onAction});
  final ConsoleService service;
  final String runId;

  /// 時系列の行（通知から開いた時など、まだ無い時は null）
  final TimelineItem? item;

  /// 行の操作（やり直す・取り消すなど）の部品を作る
  final Widget Function(TimelineItem item)? onAction;

  @override
  State<RunView> createState() => _RunViewState();
}

class _RunViewState extends State<RunView> with Loadable {
  RunProgress? _p;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 時系列の側で状態が変わった（やり直した・始まった）時は、すぐ読み直す
  @override
  void didUpdateWidget(RunView old) {
    super.didUpdateWidget(old);
    if (widget.item != null && old.item?.state != widget.item!.state) unawaited(_load());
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
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final p = _p;
    // 読めた分が今の状態。まだの間だけ、開いた時の行を使う
    final item = p?.item ?? widget.item;
    final now = DateTime.now();
    final failure = p?.failure ?? item?.failure;
    final jobs = p?.jobs ?? const <JobRef>[];
    return ReadingColumn(children: [
      if (item != null) ...[
        Text(item.text, style: t.textTheme.titleLarge!.copyWith(fontSize: 22, height: 1.4)),
        const SizedBox(height: Space.xs),
        Text([whenLabel(item.at, now), ?item.change].join('　'), style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
        if (widget.onAction != null) widget.onAction!(item),
      ],
      if (p == null && loading) Padding(padding: const EdgeInsets.only(top: Space.l), child: Text('経過を読み込んでいます', style: t.textTheme.bodyMedium)),
      if (p == null && loadError != null) ...[
        Padding(padding: const EdgeInsets.only(top: Space.l), child: Text(loadError!, style: t.textTheme.bodyMedium)),
        LineButton(label: 'もう一度読み込む', onPressed: _load),
      ],
      if (p != null) ...[
        const SectionLine('経過'),
        for (final e in p.events) TimeLine(lead: clockOf(e.at), mark: e.failed ? t.alertMark : null, padding: const EdgeInsets.only(top: Space.s), child: Text(e.text, style: t.textTheme.bodyMedium)),
        if (p.skipped != null) TimeLine(lead: '', padding: const EdgeInsets.only(top: Space.s), child: Text(p.skipped!, style: t.textTheme.bodyMedium!.copyWith(color: t.muted))),
      ],
      if (failure != null) ...[
        const SectionLine('失敗した理由'),
        FailureLines(failure: failure, resolved: item?.resolved),
        if (failure.log.isNotEmpty) ...[
          const SectionLine('該当のログ'),
          const SizedBox(height: Space.s),
          LogLines(failure.log),
        ],
      ],
      for (final j in jobs)
        if (failure == null || failure.jobId == null || j.jobId == failure.jobId || jobs.length == 1)
          Padding(
            padding: const EdgeInsets.only(top: Space.s),
            child: LineButton(
              label: jobs.length > 1 ? 'ログの全文を見る（${j.name}）' : 'ログの全文を見る',
              onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => FullLogScreen(service: widget.service, jobId: j.jobId))),
            ),
          ),
    ]);
  }
}

/// 狭い画面での、1 件の経過
class RunScreen extends StatelessWidget {
  const RunScreen({super.key, required this.service, required this.runId, this.item, this.onAction});
  final ConsoleService service;
  final String runId;
  final TimelineItem? item;
  final Widget Function(TimelineItem item)? onAction;

  @override
  Widget build(BuildContext context) => Scaffold(appBar: AppBar(title: const Text('経過')), body: RunView(service: service, runId: runId, item: item, onAction: onAction));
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
          child: SafeArea(child: SingleChildScrollView(reverse: true, padding: const EdgeInsets.all(Space.m), child: Align(alignment: Alignment.topLeft, child: LogLines(_lines)))),
        ),
      );
}
