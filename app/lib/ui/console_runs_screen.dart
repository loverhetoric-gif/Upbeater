import 'dart:async';

import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/case_logic.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import 'app_badge.dart';
import 'case_card.dart';
import 'console_common.dart';
import 'console_run_detail_screen.dart';

/// 案件カードを、画面の幅に合わせて 1〜3 列に並べる（スマホ 1 列・タブレット 2 列・広い Mac 3 列）
class CaseGrid extends StatelessWidget {
  const CaseGrid({super.key, required this.cases, required this.onOpenRun});
  final List<CaseItem> cases;
  final void Function(String runId) onOpenRun;

  static int columnsFor(double width) => width >= 1400 ? 3 : (width >= 860 ? 2 : 1);

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(builder: (context, c) {
      const gap = 12.0;
      const side = 16.0;
      final cols = columnsFor(c.maxWidth);
      final w = (c.maxWidth - side * 2 - gap * (cols - 1)) / cols;
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: side),
        child: Wrap(spacing: gap, runSpacing: gap, children: [
          for (final item in cases) SizedBox(width: w, child: CaseCard(item: item, onOpenRun: onOpenRun)),
        ]),
      );
    });
  }
}

/// 管理①：実行タブ。案件（1 本の枝・1 件の PR）ごとのカードに 5 段のメーターを出す。
/// 失敗・実行中を上に、終わって 1 日たった案件は「履歴」タブへ移る。案件にならない実行（定期・手動）は下に小さく出す
class ConsoleRunsScreen extends StatefulWidget {
  const ConsoleRunsScreen({super.key, required this.service});
  final ConsoleService service;

  @override
  State<ConsoleRunsScreen> createState() => _ConsoleRunsScreenState();
}

class _ConsoleRunsScreenState extends State<ConsoleRunsScreen> with Loadable {
  List<CaseItem> _cases = [];
  List<RunItem> _others = [];
  String? _repoFilter;
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    _reload();
    // 実行中の経過時間を進める（表示だけ。Hub には問い合わせない）
    _tick = Timer.periodic(const Duration(seconds: 30), (_) {
      if (mounted && _cases.any((c) => c.isRunning)) setState(() {});
    });
  }

  @override
  void dispose() {
    _tick?.cancel();
    super.dispose();
  }

  Future<void> _reload() => load(() async {
        if (!widget.service.configured) return;
        final r = await widget.service.fetchCases();
        _cases = sortCases(r.cases.where((c) => !c.archived));
        // 案件にならない実行（定期・手動）。取れなくても案件は出す
        try {
          final runs = await widget.service.fetchRuns(limit: 30);
          _others = runs.where((x) => x.event == 'schedule' || x.event == 'manual' || x.event == 'workflow_dispatch').take(8).toList();
        } catch (_) {
          _others = [];
        }
      });

  List<String> get _repos {
    final seen = <String>{for (final c in _cases) if (c.repo.isNotEmpty) c.repo};
    return seen.toList()..sort();
  }

  void _openRun(String runId) async {
    await Navigator.of(context).push(MaterialPageRoute(builder: (_) => ConsoleRunDetailScreen(service: widget.service, runId: runId)));
    _reload();
  }

  @override
  Widget build(BuildContext context) {
    final visible = _repoFilter == null ? _cases : _cases.where((c) => c.repo == _repoFilter).toList();
    final others = _repoFilter == null ? _others : _others.where((r) => r.repo == _repoFilter).toList();
    final t = Theme.of(context);
    return LoadView(
      loading: loading && _cases.isEmpty,
      error: _cases.isEmpty ? loadError : null,
      configured: widget.service.configured,
      onRetry: _reload,
      child: RefreshIndicator(
        onRefresh: _reload,
        child: ListView(padding: const EdgeInsets.only(bottom: 20), children: [
          if (loadError != null)
            ListTile(leading: const Icon(Icons.warning_amber), title: Text(loadError!), trailing: IconButton(icon: const Icon(Icons.refresh), onPressed: _reload)),
          RepoFilterChips(repos: _repos, selected: _repoFilter, onSelected: (r) => setState(() => _repoFilter = r)),
          const SizedBox(height: 6),
          if (visible.isEmpty)
            const Padding(
              padding: EdgeInsets.all(28),
              child: Text('進行中の案件はありません\n終わった案件は「履歴」タブにあります', textAlign: TextAlign.center),
            )
          else
            CaseGrid(cases: visible, onOpenRun: _openRun),
          if (others.isNotEmpty) ...[
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 22, 20, 6),
              child: Text('その他の実行（定期・手動）', style: t.textTheme.labelLarge?.copyWith(color: t.colorScheme.onSurfaceVariant, letterSpacing: 0.6)),
            ),
            for (final run in others) _otherRun(context, run),
          ],
        ]),
      ),
    );
  }

  Widget _otherRun(BuildContext context, RunItem run) {
    final t = Theme.of(context);
    final st = RunStatusStyle.of(run.status, run.conclusion);
    return ListTile(
      dense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 20),
      leading: AppBadge(repo: run.repo, size: 28),
      title: Text('${repoDisplayName(run.repo)}・${run.workflow.split('/').last}', overflow: TextOverflow.ellipsis),
      subtitle: Text('${runEventLabel(run.event)}・${formatRelative(run.createdAt)}', style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant)),
      trailing: StatusChip(label: st.label, icon: st.icon, tone: st.tone),
      onTap: () => _openRun(run.runId),
    );
  }
}
