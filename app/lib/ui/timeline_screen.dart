import 'dart:async';

import 'package:flutter/material.dart';

import '../app_service.dart';
import '../console_service.dart';
import '../core/timeline_models.dart';
import '../natural_tune_service.dart';
import '../notification_service.dart';
import '../push_service.dart';
import 'console_common.dart';
import 'console_settings_screen.dart';
import 'run_view.dart';
import 'send_sheet.dart';
import 'theme.dart';

/// 最初の画面：公開・TestFlight の 1 本の時系列（docs/DESIGN.md「E. 画面」）。
/// 上から、これから → いま → 終わった事（新しい順）。文は Hub が作り、ここでは並べるだけ
class TimelineScreen extends StatefulWidget {
  const TimelineScreen({super.key, required this.service, this.note, this.notifier, this.receiver, this.opened});
  final ConsoleService service;

  /// 認証の注意
  final String? note;
  final ConsoleNotifier? notifier;

  /// この端末への配布（iOS には無い）
  final AppService? receiver;

  /// 通知を押して開く実行の番号
  final ValueNotifier<String?>? opened;

  @override
  State<TimelineScreen> createState() => _TimelineScreenState();
}

class _TimelineScreenState extends State<TimelineScreen> with WidgetsBindingObserver {
  Timeline? _t;

  /// 読み進めた古い分
  final List<TimelineItem> _older = [];
  int? _nextBefore;
  bool _loadingMore = false;
  String? _error;
  String? _repo;
  TimelineItem? _selected;
  String? _selectedId;
  bool _busy = false;

  /// 止まっている物が 3 件以上ある時、すべて出すか
  bool _allStopped = false;
  int _request = 0;
  Timer? _refresh;
  Timer? _clock;
  final _scroll = ScrollController();
  final Map<String, GlobalKey> _keys = {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.service.addListener(_onConnectionChanged);
    widget.opened?.addListener(_openFromPush);
    widget.notifier?.startPolling();
    _scroll.addListener(() {
      if (_scroll.position.extentAfter < 600) unawaited(_more());
    });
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
    _clock?.cancel();
    _scroll.dispose();
    super.dispose();
  }

  void _onConnectionChanged() {
    setState(() {
      _t = null;
      _older.clear();
      _repo = null;
      _selected = null;
      _selectedId = null;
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

  Future<void> _load() async {
    _refresh?.cancel();
    if (!widget.service.configured) return;
    final request = ++_request;
    try {
      final t = await widget.service.fetchTimeline(repo: _repo);
      if (!mounted || request != _request) return;
      setState(() {
        // 読み進めている時は、1 ページ目から押し出された行を古い分へ移す。前の 1 ページ目とつながらなければ、間が抜けるので読み直す
        final before = _t?.done ?? const <TimelineItem>[];
        final now = {for (final i in [...t.upcoming, ...t.running, ...t.done]) i.runId};
        if (_older.isNotEmpty && before.any((i) => t.done.any((d) => d.runId == i.runId))) {
          final merged = [for (final i in [...before, ..._older]) if (!now.contains(i.runId) && !i.at.isAfter(t.done.last.at)) i];
          _older
            ..clear()
            ..addAll(merged);
        } else {
          _older.clear();
        }
        if (_older.isEmpty) _nextBefore = t.nextBefore;
        _t = t;
        _error = null;
        for (final i in [...t.upcoming, ...t.running, ...t.done]) {
          if (i.runId == _selectedId) _selected = i;
        }
      });
    } catch (e) {
      if (mounted && request == _request) setState(() => _error = '$e');
    }
    if (!mounted || request != _request) return;
    // 経過時間は、動いている物がある間だけ 1 秒ごとに進める
    final active = _t != null && (_t!.running.isNotEmpty || _t!.upcoming.isNotEmpty);
    if (_t?.running.isNotEmpty ?? false) {
      _clock ??= Timer.periodic(const Duration(seconds: 1), (_) => setState(() {}));
    } else {
      _clock?.cancel();
      _clock = null;
    }
    _refresh = Timer(Duration(seconds: active ? 10 : 60), () => unawaited(_load()));
    _fill();
  }

  /// 1 回の答えで画面が埋まらない時（送らない実行が多いアプリ）は、続きを読む。続けて読むのは 3 回まで。その先は「続きを読む」
  void _fill([int left = 3]) => WidgetsBinding.instance.addPostFrameCallback((_) async {
        if (!mounted || left == 0 || _nextBefore == null || !_scroll.hasClients || _scroll.position.maxScrollExtent > 0) return;
        if (await _more()) _fill(left - 1);
      });

  /// 続きを読む。読めたら true
  Future<bool> _more() async {
    final before = _nextBefore;
    if (_loadingMore || before == null || !widget.service.configured) return false;
    setState(() => _loadingMore = true);
    final request = _request;
    final repo = _repo;
    try {
      final t = await widget.service.fetchTimeline(repo: repo, before: before);
      if (!mounted || repo != _repo) return false;
      setState(() {
        final seen = {for (final i in [...?_t?.upcoming, ...?_t?.running, ...?_t?.done]) i.runId, ..._older.map((d) => d.runId)};
        _older.addAll(t.done.where((d) => !seen.contains(d.runId)));
        _nextBefore = t.nextBefore;
      });
      return true;
    } catch (e) {
      if (mounted && request == _request) _say('$e');
      return false;
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  void _say(String text) => ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text)));

  /// 操作して、結果をその場の時系列に出す
  Future<void> _act(Future<String> Function() f) async {
    if (_busy) return;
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

  Future<void> _send(SendKind kind) async {
    final c = await showSendSheet(context, kind: kind, apps: _t?.apps ?? const [], repo: _repo);
    if (c == null || !mounted) return;
    // 送った物は一番上に出るので、上へ戻す
    if (_scroll.hasClients) _scroll.jumpTo(0);
    await _act(() => widget.service.send(kind, c.repo, top: c.top, files: c.files));
  }

  void _filter(String? repo) {
    if (repo == _repo) return;
    setState(() {
      _allStopped = false;
      _repo = repo;
      _older.clear();
      _nextBefore = null;
      _selected = null;
      _selectedId = null;
    });
    if (_scroll.hasClients) _scroll.jumpTo(0);
    unawaited(_load());
  }

  bool get _wide => MediaQuery.sizeOf(context).width >= kWideWidth;

  void _open(TimelineItem? item, String runId) {
    if (_wide) {
      setState(() {
        _selected = item;
        _selectedId = runId;
      });
      return;
    }
    Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => RunScreen(service: widget.service, runId: runId, item: item, onAction: _actions)));
  }

  void _openFromPush() {
    final id = widget.opened?.value;
    if (id == null || !mounted || !widget.service.configured) return;
    widget.opened!.value = null;
    TimelineItem? item;
    for (final i in [...?_t?.upcoming, ...?_t?.running, ...?_t?.done, ..._older]) {
      if (i.runId == id) item = i;
    }
    _open(item, id);
  }

  /// 止まっている文を押した時：その失敗の行へ移る。行がまだ読めていなければ経過を開く
  void _jump(String runId) {
    final c = _keys[runId]?.currentContext;
    if (c == null) return _open(null, runId);
    final still = MediaQuery.disableAnimationsOf(context) || NaturalTuneScope.levelOf(context).foregroundSyncOnly;
    unawaited(Scrollable.ensureVisible(c, alignment: 0.1, duration: still ? Duration.zero : const Duration(milliseconds: 250)));
    if (_wide) {
      for (final i in [...?_t?.done, ..._older]) {
        if (i.runId == runId) _open(i, runId);
      }
    }
  }

  void _settings() => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ConsoleSettingsScreen(service: widget.service, receiver: widget.receiver)));

  Widget _actions(TimelineItem i) {
    void act(Future<String> Function() f) {
      if (!_wide) Navigator.of(context).popUntil((r) => r.isFirst);
      unawaited(_act(f));
    }

    final buttons = <Widget>[
      if (i.state == ItemState.waiting) ...[
        if (!i.top) LineButton(label: '最優先にする', urgent: true, onPressed: _busy ? null : () => act(() => widget.service.promote(i.runId))),
        LineButton(label: '取り消す', onPressed: _busy ? null : () => act(() => _cancel(i))),
      ],
      if (i.state == ItemState.failed && i.resolved == null) LineButton(label: '最優先でやり直す', urgent: true, onPressed: _busy ? null : () => act(() => widget.service.retry(i.runId))),
    ];
    return buttons.isEmpty ? const SizedBox.shrink() : Wrap(spacing: Space.s, children: buttons);
  }

  Future<String> _cancel(TimelineItem i) async {
    await widget.service.cancel(i.runId);
    return '取り消しました';
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final configured = widget.service.configured;
    final left = Column(children: [
      _header(t),
      if (widget.note != null) Padding(padding: const EdgeInsets.fromLTRB(Space.m, 0, Space.m, Space.s), child: Text(widget.note!, style: t.textTheme.bodySmall!.copyWith(color: t.muted))),
      if (configured && (_t?.apps.length ?? 0) > 1) _apps(t),
      Expanded(
        child: LoadView(
          loading: _t == null && _error == null,
          error: _t == null ? _error : null,
          configured: configured,
          onRetry: _load,
          onConnect: _settings,
          child: _t == null ? const SizedBox.shrink() : RefreshIndicator(onRefresh: _load, child: _list(t, _t!)),
        ),
      ),
      if (configured && _t != null) ...[
        Divider(height: 1, color: t.rule),
        SendButtons(
          left: SendKind.deploy.action,
          right: SendKind.testflight.action,
          onLeft: _busy ? null : () => _send(SendKind.deploy),
          onRight: _busy ? null : () => _send(SendKind.testflight),
        ),
      ],
    ]);
    return Scaffold(
      body: SafeArea(
        child: !_wide
            ? left
            : Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Expanded(flex: 5, child: left),
                VerticalDivider(width: 1, color: t.rule),
                Expanded(
                  flex: 6,
                  child: _selectedId == null
                      ? Center(child: Text('行を選ぶと、経過とログをここに出します', style: t.textTheme.bodyMedium!.copyWith(color: t.muted)))
                      : RunView(key: ValueKey(_selectedId), service: widget.service, runId: _selectedId!, item: _selected, onAction: _actions),
                ),
              ]),
      ),
    );
  }

  Widget _header(ThemeData t) => Padding(
        padding: const EdgeInsets.fromLTRB(Space.m, Space.xs, Space.xs, 0),
        child: Row(children: [
          Expanded(child: Text('Upbeater', style: t.textTheme.titleLarge!.copyWith(fontSize: 18, letterSpacing: 1.2))),
          IconButton(onPressed: _settings, tooltip: '設定', constraints: const BoxConstraints(minWidth: 48, minHeight: 48), icon: const Icon(Icons.settings_outlined, size: 22)),
        ]),
      );

  /// アプリの名前を横に並べて絞る。選んでいる物に下線を引く
  Widget _apps(ThemeData t) {
    Widget name(String label, String? repo) {
      final on = _repo == repo;
      return Semantics(
        selected: on,
        button: true,
        child: InkWell(
          onTap: () => _filter(repo),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: kTouch, minWidth: kTouch),
            child: Align(
              widthFactor: 1,
              child: DecoratedBox(
                decoration: BoxDecoration(border: Border(bottom: BorderSide(width: 1.5, color: on ? t.colorScheme.onSurface : Colors.transparent))),
                child: Padding(padding: const EdgeInsets.symmetric(vertical: 4), child: Text(label, style: t.textTheme.bodyMedium!.copyWith(height: 1.3, color: on ? null : t.muted, fontWeight: on ? FontWeight.w600 : null))),
              ),
            ),
          ),
        ),
      );
    }

    return SizedBox(
      width: double.infinity,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: Space.m),
        child: Row(children: [
          name('すべて', null),
          for (final a in _t!.apps) Padding(padding: const EdgeInsets.only(left: Space.l), child: name(a.app, a.repo)),
        ]),
      ),
    );
  }

  Widget _list(ThemeData t, Timeline tl) {
    final now = DateTime.now();
    bool shown(String repo) => _repo == null || repo == _repo;
    final upcoming = [for (final i in tl.upcoming) if (shown(i.repo)) i];
    final running = [for (final i in tl.running) if (shown(i.repo)) i];
    final done = [for (final i in [...tl.done, ..._older]) if (shown(i.repo)) i];
    final stopped = [for (final s in tl.stopped) if (shown(s.repo)) s];
    final children = <Widget>[
      if (_error != null) Padding(padding: const EdgeInsets.only(top: Space.m), child: Text('最新を読み込めませんでした。$_error', style: t.textTheme.bodySmall!.copyWith(color: t.muted))),
      for (final s in _allStopped ? stopped : stopped.take(2)) _stopped(t, s),
      if (!_allStopped && stopped.length > 2) LineButton(label: 'ほか ${stopped.length - 2} 件も止まっています', onPressed: () => setState(() => _allStopped = true)),
      if (!tl.online) Padding(padding: const EdgeInsets.only(top: Space.m), child: Text('Mac がオフラインです。送った物は、つながり次第始まります', style: t.textTheme.bodyMedium)),
      if (upcoming.isNotEmpty) const SectionLine('これから'),
      for (final (n, i) in upcoming.indexed) _row(t, i, lead: n == 0 ? '次' : '${n + 1}', now: now),
      if (running.isNotEmpty) const SectionLine('いま'),
      for (final i in running) _row(t, i, lead: clockOf(i.startedAt ?? i.at), now: now),
    ];
    DateTime? day;
    for (final i in done) {
      if (day == null || day.day != i.at.day || day.month != i.at.month || day.year != i.at.year) {
        children.add(SectionLine(dayLabel(i.at, now)));
        day = i.at;
      }
      children.add(_row(t, i, lead: clockOf(i.at), now: now));
    }
    if (done.isEmpty && upcoming.isEmpty && running.isEmpty && _nextBefore == null) {
      children.add(Padding(padding: const EdgeInsets.only(top: Space.l), child: Text('公開・TestFlight の記録はまだありません', style: t.textTheme.bodyMedium)));
    }
    if (!_loadingMore && _nextBefore != null) children.add(LineButton(label: '続きを読む', onPressed: () => unawaited(_more())));
    if (_loadingMore) children.add(Padding(padding: const EdgeInsets.symmetric(vertical: Space.m), child: Text('続きを読み込んでいます', style: t.textTheme.bodySmall!.copyWith(color: t.muted))));
    // 止まっている文から行へ移るため、すべての行を組んでおく（1 回に読むのは 30 件）
    return SingleChildScrollView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(bottom: Space.xl),
      // 行は、選んだ時の地の色が端まで届くように自分で余白を持つ
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final c in children) c is _RowBox ? c : Padding(padding: const EdgeInsets.symmetric(horizontal: Space.m), child: c)]),
    );
  }

  /// 止まっている物：いつから・何が・なぜ。左に朱の細い線
  Widget _stopped(ThemeData t, StoppedItem s) => Padding(
        padding: const EdgeInsets.only(top: Space.m),
        child: InkWell(
          onTap: () => _jump(s.runId),
          child: DecoratedBox(
            decoration: BoxDecoration(border: Border(left: BorderSide(color: t.alertMark, width: 2))),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(Space.m, 2, 0, 2),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Text(s.text, style: t.textTheme.bodyMedium!.copyWith(fontSize: 16, height: 1.45, fontWeight: FontWeight.w600)),
                Text(s.sub, style: t.textTheme.bodyMedium!.copyWith(height: 1.45)),
              ]),
            ),
          ),
        ),
      );

  Widget _row(ThemeData t, TimelineItem i, {required String lead, required DateTime now}) {
    final failed = i.state == ItemState.failed;
    final open = failed && i.resolved == null && i.failure != null;
    final mark = switch (i.state) {
      ItemState.failed when i.resolved == null => t.alertMark,
      ItemState.waiting when i.top => t.alertMark,
      ItemState.running => t.workingMark,
      _ => null,
    };
    final notes = [
      if (i.top && i.state == ItemState.waiting) '最優先',
      ?i.note,
      if (i.state == ItemState.running && i.startedAt != null) elapsedLabel(now.difference(i.startedAt!)),
      ?i.resolved,
    ];
    final selected = _wide && _selectedId == i.runId;
    return _RowBox(
      key: _keys.putIfAbsent(i.runId, GlobalKey.new),
      color: selected ? t.colorScheme.surfaceContainerLow : null,
      child: InkWell(
        onTap: () => _open(i, i.runId),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 12, horizontal: Space.m),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            TimeLine(
              lead: lead,
              mark: mark,
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(i.text, style: t.textTheme.bodyLarge!.copyWith(fontWeight: open ? FontWeight.w600 : null)),
                if (i.change != null) Text(i.change!, style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
                if (notes.isNotEmpty) Text(notes.join('　'), style: t.textTheme.bodySmall!.copyWith(fontFeatures: const [FontFeature.tabularFigures()])),
              ]),
            ),
            if (open) FailureLines(failure: i.failure!),
            if (open || i.state == ItemState.waiting)
              Padding(
                padding: const EdgeInsets.only(left: kGutter),
                child: _actions(i),
              ),
          ]),
        ),
      ),
    );
  }
}

/// 時系列の 1 行の地と、下の罫線
class _RowBox extends StatelessWidget {
  const _RowBox({super.key, required this.child, this.color});
  final Widget child;
  final Color? color;

  @override
  Widget build(BuildContext context) => Material(
        color: color ?? Colors.transparent,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          child,
          Padding(padding: const EdgeInsets.symmetric(horizontal: Space.m), child: Divider(height: 1, color: Theme.of(context).rule)),
        ]),
      );
}

/// 通知を押して開いた実行の番号を、OS から受け取る
Future<ValueNotifier<String?>> listenOpenedRuns() async {
  final opened = ValueNotifier<String?>(null);
  await PushOpened(opened).start();
  return opened;
}
