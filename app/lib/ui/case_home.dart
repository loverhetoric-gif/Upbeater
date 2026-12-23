import 'dart:async';

import 'package:flutter/material.dart';

import '../app_service.dart';
import '../console_service.dart';
import '../core/case_logic.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import '../core/timeline_models.dart';
import '../natural_tune_service.dart';
import '../notification_service.dart';
import '../push_service.dart';
import 'app_badge.dart';
import 'case_card.dart';
import 'console_attention_screen.dart';
import 'console_common.dart';
import 'console_history_screen.dart';
import 'console_settings_screen.dart';
import 'run_actions.dart';
import 'run_view.dart';
import 'send_sheet.dart';

/// 最初の画面：案件カードの並びと、公開・TestFlight を送る操作（docs/DESIGN.md「E. 画面：案件カード」）
class CaseHome extends StatefulWidget {
  const CaseHome({super.key, required this.service, this.note, this.notifier, this.receiver, this.opened});
  final ConsoleService service;

  /// 認証の注意
  final String? note;
  final ConsoleNotifier? notifier;

  /// この端末への配布（iOS には無い）
  final AppService? receiver;

  /// 通知を押して開く実行の番号
  final ValueNotifier<String?>? opened;

  @override
  State<CaseHome> createState() => _CaseHomeState();
}

class _CaseHomeState extends State<CaseHome> with WidgetsBindingObserver {
  CasesResult? _cases;
  Timeline? _timeline;
  String? _error;

  /// 絞り込んでいるアプリ。null は全て
  String? _repo;
  bool _busy = false;

  /// これまでに読んだアプリ（repo → 名前）。絞り込んでいる間も、ほかのアプリと「全て」を選べるようにする
  final _names = <String, String>{};
  int _request = 0;
  Timer? _refresh;
  final _scroll = ScrollController();

  /// 「その他の実行」に出す、終わった物の件数
  static const _othersShown = 8;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.service.addListener(_onConnectionChanged);
    widget.opened?.addListener(_openFromPush);
    widget.notifier?.startPolling();
    unawaited(_load());
    WidgetsBinding.instance.addPostFrameCallback((_) => _openFromPush());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.service.removeListener(_onConnectionChanged);
    widget.opened?.removeListener(_openFromPush);
    widget.notifier?.stopPolling();
    _refresh?.cancel();
    _scroll.dispose();
    super.dispose();
  }

  void _onConnectionChanged() {
    setState(() {
      _cases = null;
      _timeline = null;
      _error = null;
      _repo = null;
      _names.clear();
    });
    unawaited(_load());
  }

  /// 前面に戻ったらすぐ読み直す。NATURAL TUNE. の「省」では、裏にいる間は通知の確認を止める
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      widget.notifier?.startPolling();
      unawaited(widget.notifier?.checkNow().then((_) {}, onError: (_) {}));
      unawaited(_load());
    } else if (state == AppLifecycleState.paused) {
      _refresh?.cancel();
      if (NaturalTuneScope.levelOf(context).foregroundSyncOnly) widget.notifier?.stopPolling();
    }
  }

  static Future<(T?, String?)> _try<T>(Future<T> f) async {
    try {
      return (await f, null);
    } catch (e) {
      return (null, '$e');
    }
  }

  /// カードと、送る操作の材料を並行に読む。片方が読めなくても、読めた方は出す
  Future<void> _load() async {
    _refresh?.cancel();
    if (!widget.service.configured) return;
    final request = ++_request;
    final repo = _repo;
    final (cases, timeline) = await (_try(widget.service.fetchCases(repo: repo)), _try(widget.service.fetchTimeline(repo: repo))).wait;
    if (!mounted || request != _request) return;
    setState(() {
      _cases = cases.$1 ?? _cases;
      _timeline = timeline.$1 ?? _timeline;
      _error = cases.$2 ?? timeline.$2;
      _names.addAll({
        for (final c in _cases?.cases ?? const <CaseItem>[]) if (!c.archived) c.repo: caseApp(c),
        for (final a in _timeline?.apps ?? const <TimelineApp>[]) a.repo: a.app,
      });
    });
    final active = (_timeline?.upcoming.isNotEmpty ?? false) ||
        (_timeline?.running.isNotEmpty ?? false) ||
        (_cases?.cases.any((c) => c.stages.any((s) => s.state == 'running' && s.runId != null)) ?? false);
    _refresh = Timer(Duration(seconds: active ? 10 : 60), () => unawaited(_load()));
  }

  void _say(String text) => ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));

  /// 操作して、結果をその場のカードに出す
  Future<void> _act(Future<String> Function() f) async {
    if (_busy) {
      _say('前の操作の途中です。終わってからもう一度押してください');
      return;
    }
    setState(() => _busy = true);
    try {
      final message = await f();
      if (mounted) _say(message);
      await _load();
    } catch (e) {
      if (mounted) _say('$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// カードの操作。経過の画面から押した時は、最初の画面へ戻って結果を出す
  RunActions _actions({bool pop = false}) {
    void act(Future<String> Function() f) {
      if (pop) Navigator.of(context).popUntil((r) => r.isFirst);
      unawaited(_act(f));
    }

    return RunActions(
      // 経過の画面は開いた時の値のままになるので、押した時に確かめる
      busy: !pop && _busy,
      retry: (id, {required top}) => act(() => widget.service.retry(id, top: top)),
      promote: (id) => act(() => widget.service.promote(id)),
      cancel: (id) => act(() async {
        await widget.service.cancel(id);
        return '取り消しました';
      }),
    );
  }

  Future<void> _send(SendKind kind) async {
    final c = await showSendSheet(context, kind: kind, apps: _timeline?.apps ?? const [], repo: _repo);
    if (c == null || !mounted) return;
    // 送った物は上に出るので、上へ戻す
    if (_scroll.hasClients) _scroll.jumpTo(0);
    await _act(() => widget.service.send(kind, c.repo, top: c.top, files: c.files));
  }

  void _filter(String? repo) {
    if (repo == _repo) return;
    setState(() => _repo = repo);
    if (_scroll.hasClients) _scroll.jumpTo(0);
    unawaited(_load());
  }

  void _push(Widget screen) => unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => screen)));

  void _open(String runId) {
    TimelineItem? item;
    for (final i in [...?_timeline?.upcoming, ...?_timeline?.running, ...?_timeline?.done]) {
      if (i.runId == runId) item = i;
    }
    _push(RunScreen(service: widget.service, runId: runId, item: item, actions: _actions(pop: true)));
  }

  void _openFromPush() {
    final id = widget.opened?.value;
    if (id == null || !mounted || !widget.service.configured) return;
    widget.opened!.value = null;
    _open(id);
  }

  void _settings() => _push(ConsoleSettingsScreen(service: widget.service, receiver: widget.receiver));

  static Widget _page(String title, Widget body) => Scaffold(appBar: AppBar(title: Text(title)), body: SafeArea(top: false, child: body));

  @override
  Widget build(BuildContext context) {
    final configured = widget.service.configured;
    final ready = _cases != null || _timeline != null;
    return Scaffold(
      appBar: AppBar(title: const Text('Upbeater'), actions: [
        if (configured) IconButton(onPressed: () => _push(_page('履歴', ConsoleHistoryScreen(service: widget.service))), tooltip: '履歴', icon: const Icon(Icons.history)),
        IconButton(onPressed: _settings, tooltip: '設定', icon: const Icon(Icons.settings_outlined)),
        const SizedBox(width: 4),
      ]),
      body: SafeArea(
        top: false,
        child: LoadView(
          loading: !ready && _error == null,
          error: ready ? null : _error,
          configured: configured,
          onRetry: _load,
          onConnect: _settings,
          child: RefreshIndicator(onRefresh: _load, child: _list(context)),
        ),
      ),
      bottomNavigationBar: configured && _timeline != null ? _sendBar(context) : null,
    );
  }

  Widget _sendBar(BuildContext context) {
    Widget button(SendKind kind, IconData icon) => Expanded(
          child: FilledButton.icon(
            style: FilledButton.styleFrom(padding: const EdgeInsets.symmetric(horizontal: 8)),
            onPressed: _busy ? null : () => _send(kind),
            icon: Icon(icon, size: 20),
            label: Text(kind.action, textAlign: TextAlign.center),
          ),
        );
    return DecoratedBox(
      decoration: BoxDecoration(border: Border(top: BorderSide(color: Theme.of(context).colorScheme.outlineVariant))),
      child: SafeArea(
        top: false,
        child: Center(
          heightFactor: 1,
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
              child: Row(children: [button(SendKind.deploy, Icons.rocket_launch_outlined), const SizedBox(width: 10), button(SendKind.testflight, Icons.send_outlined)]),
            ),
          ),
        ),
      ),
    );
  }

  Widget _list(BuildContext context) {
    final t = Theme.of(context);
    bool shown(String repo) => _repo == null || repo == _repo;
    final tl = _timeline;
    final all = [for (final c in _cases?.cases ?? const <CaseItem>[]) if (!c.archived) c];
    final visible = sortCases(all.where((c) => shown(c.repo)));
    // カードに出ている実行は、下に重ねて出さない。同じ段の別の実行は、待ち・実行中の間は下に出して操作できるようにする
    final onCards = {for (final c in all) for (final s in c.stages) ?s.runId};
    final related = {for (final c in all) for (final s in c.stages) ...s.relatedRunIds};
    bool other(TimelineItem i) => shown(i.repo) && !onCards.contains(i.runId) && i.resolved == null;
    final ended = [...?tl?.done.where((i) => other(i) && !related.contains(i.runId))];
    // 未解消の失敗は、後の成功に押し出されない（同じ失敗は最後の 1 件）。成功は 1 日で外す（カードと同じ）
    final failures = <String>{};
    final since = DateTime.now().subtract(const Duration(days: 1));
    final others = [
      ...?tl?.upcoming.where(other),
      ...?tl?.running.where(other),
      ...ended.where((i) => i.state == ItemState.failed && failures.add('${i.repo} ${i.text}')),
      ...ended.where((i) => i.state != ItemState.failed && i.at.isAfter(since)).take(_othersShown),
    ];
    final note = t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant);
    return ListView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(bottom: 20),
      children: [
        if (widget.note != null) Padding(padding: const EdgeInsets.fromLTRB(16, 8, 16, 0), child: Text(widget.note!, style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.error))),
        _summary(context, visible),
        RepoFilterChips(repos: _names.keys.toList()..sort(), names: _names, selected: _repo, onSelected: _filter),
        if (_error != null) ListTile(leading: const Icon(Icons.warning_amber), title: Text('最新を読み込めませんでした：$_error'), trailing: IconButton(tooltip: '読み直す', icon: const Icon(Icons.refresh), onPressed: _load)),
        if (tl != null && !tl.online) const ListTile(leading: Icon(Icons.cloud_off), title: Text('Mac がオフラインです。送った物は、つながり次第始まります')),
        const SizedBox(height: 6),
        if (visible.isEmpty)
          Padding(padding: const EdgeInsets.all(28), child: Text(_cases == null ? '案件を読み込めませんでした' : '進行中の案件はありません\n終わった案件は、右上の「履歴」にあります', textAlign: TextAlign.center))
        else
          CaseGrid(
            cases: visible,
            onOpenRun: _open,
            actions: _actions(),
            waitNotes: {for (final i in tl?.upcoming ?? const <TimelineItem>[]) if (i.note != null) i.runId: i.note!},
          ),
        if (others.isNotEmpty) ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 22, 20, 6),
            child: Text('その他の実行', style: t.textTheme.labelLarge?.copyWith(color: t.colorScheme.onSurfaceVariant, letterSpacing: 0.6)),
          ),
          for (final i in others) _other(context, i, note),
        ],
      ],
    );
  }

  Widget _other(BuildContext context, TimelineItem i, TextStyle? style) {
    final st = RunStatusStyle.ofItem(i);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      ListTile(
        dense: true,
        contentPadding: const EdgeInsets.symmetric(horizontal: 20),
        leading: AppBadge(repo: i.repo, size: 28),
        title: Text(i.text, maxLines: 2, overflow: TextOverflow.ellipsis),
        subtitle: Text([whenLabel(i.startedAt != null && i.state == ItemState.running ? i.startedAt : i.at, DateTime.now()), if (i.top && i.state == ItemState.waiting) '最優先', ?i.note, ?i.change].join('・'), maxLines: 2, overflow: TextOverflow.ellipsis, style: style),
        trailing: StatusChip(label: st.label, icon: st.icon, tone: st.tone),
        onTap: () => _open(i.runId),
      ),
      if (i.state == ItemState.waiting) Padding(padding: const EdgeInsets.fromLTRB(64, 0, 20, 8), child: _actions().waitButtons(i.runId, top: i.top)),
    ]);
  }

  /// 上の集計：実行中・直近の失敗（未解消）・対応待ち
  Widget _summary(BuildContext context, List<CaseItem> cases) {
    final scheme = Theme.of(context).colorScheme;
    final sum = caseSummary(cases);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
      child: Row(children: [
        _summaryCard(context, label: '実行中', count: sum.running, icon: Icons.play_circle_fill, color: toneColor('busy', scheme)),
        const SizedBox(width: 10),
        _summaryCard(context, label: '直近の失敗', count: sum.failures, icon: Icons.error_outline, color: toneColor('error', scheme)),
        const SizedBox(width: 10),
        _summaryCard(
          context,
          label: '対応待ち',
          count: _cases?.openAttention ?? 0,
          icon: Icons.warning_amber,
          color: toneColor('attention', scheme),
          onTap: () => _push(_page('要対応', ConsoleAttentionScreen(service: widget.service))),
        ),
      ]),
    );
  }

  Widget _summaryCard(BuildContext context, {required String label, required int count, required IconData icon, required Color color, VoidCallback? onTap}) {
    final t = Theme.of(context);
    return Expanded(
      child: Card(
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Row(children: [
                Icon(icon, size: 16, color: color),
                const SizedBox(width: 6),
                Expanded(child: Text(label, style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant), overflow: TextOverflow.ellipsis)),
              ]),
              const SizedBox(height: 2),
              Text('$count件', style: t.textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w800, color: count > 0 ? color : null)),
            ]),
          ),
        ),
      ),
    );
  }
}

/// 通知を押して開いた実行の番号を、OS から受け取る
Future<ValueNotifier<String?>> listenOpenedRuns() async {
  final opened = ValueNotifier<String?>(null);
  await PushOpened(opened).start();
  return opened;
}
