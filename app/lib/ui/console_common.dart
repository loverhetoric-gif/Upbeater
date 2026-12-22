import 'package:flutter/material.dart';

import '../core/operation_labels.dart';
import '../core/timeline_models.dart';
import 'app_badge.dart';

/// 共通の部品。色・言い方は受け手の画面（theme.dart の StatusStyle）に揃える

/// 状態チップ（色の帯＋アイコン＋ラベル）
class StatusChip extends StatelessWidget {
  const StatusChip({super.key, required this.label, required this.icon, required this.tone});
  final String label;
  final IconData icon;
  final String tone;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final color = toneColor(tone, scheme);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: color.withValues(alpha: 0.14), borderRadius: BorderRadius.circular(999), border: Border.all(color: color.withValues(alpha: 0.45))),
      child: Row(mainAxisSize: MainAxisSize.min, children: [
        Icon(icon, size: 13, color: color),
        const SizedBox(width: 4),
        Text(label, style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.w600)),
      ]),
    );
  }
}

/// アプリ（repo）での絞り込みチップ列。「全て」＋各 repo（バッジ付き）
class RepoFilterChips extends StatelessWidget {
  const RepoFilterChips({super.key, required this.repos, required this.selected, required this.onSelected, this.names = const {}});
  final List<String> repos;

  /// アプリの名前（無い物はリポジトリの名前）
  final Map<String, String> names;

  /// 選択中の repo。null は「全て」
  final String? selected;
  final ValueChanged<String?> onSelected;

  @override
  Widget build(BuildContext context) {
    if (repos.length < 2) return const SizedBox.shrink();
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 4),
      child: Row(children: [
        ChoiceChip(label: const Text('全て'), selected: selected == null, onSelected: (_) => onSelected(null)),
        for (final repo in repos) ...[
          const SizedBox(width: 8),
          ChoiceChip(
            avatar: AppBadge(repo: repo, size: 20),
            label: Text(names[repo] ?? repoDisplayName(repo)),
            selected: selected == repo,
            onSelected: (_) => onSelected(repo),
          ),
        ],
      ]),
    );
  }
}

/// 実行の状態・結果の表示（theme.dart の StatusStyle は受け手の導入状態用なので、こちらは別に持つ）
class RunStatusStyle {
  const RunStatusStyle(this.label, this.icon, this.tone);
  final String label;
  final IconData icon;
  final String tone; // ok・busy・warn・error・neutral

  static RunStatusStyle of(String status, String? conclusion) {
    if (status == 'running') return const RunStatusStyle('実行中', Icons.play_circle_fill, 'busy');
    if (status == 'queued') return const RunStatusStyle('待ち', Icons.schedule, 'warn');
    return switch (conclusion) {
      'success' => const RunStatusStyle('成功', Icons.check_circle, 'ok'),
      'failure' => const RunStatusStyle('失敗', Icons.error_outline, 'error'),
      'definition_error' => const RunStatusStyle('定義の誤り', Icons.error_outline, 'error'),
      'cancelled' => const RunStatusStyle('取り消し', Icons.cancel_outlined, 'neutral'),
      _ => const RunStatusStyle('不明', Icons.help_outline, 'neutral'),
    };
  }

  /// 時系列の行（待ち・実行中・終わった物）の状態
  static RunStatusStyle ofItem(TimelineItem i) => switch (i.state) {
        ItemState.waiting => of('queued', null),
        ItemState.running => of('running', null),
        ItemState.done => of('completed', 'success'),
        ItemState.failed when i.resolved != null => const RunStatusStyle('解消済み', Icons.check_circle_outline, 'neutral'),
        ItemState.failed => of('completed', 'failure'),
        ItemState.cancelled => of('completed', 'cancelled'),
      };

  Color color(ColorScheme s) => toneColor(tone, s);
}

/// 読み込み・失敗・未設定の表示つきで一覧画面を作るための共通部品
class LoadView extends StatelessWidget {
  const LoadView({super.key, required this.loading, required this.error, required this.configured, required this.onRetry, required this.child, this.onConnect});

  /// まだつないでいない時に、設定を開く
  final VoidCallback? onConnect;
  final bool loading;
  final String? error;
  final bool configured;
  final VoidCallback onRetry;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    if (!configured) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Text('まだ接続設定がありません。\n設定で Hub の URL と接続コードを入れてください。', textAlign: TextAlign.center),
            if (onConnect != null) ...[const SizedBox(height: 12), FilledButton.tonal(onPressed: onConnect, child: const Text('設定を開く'))],
          ]),
        ),
      );
    }
    if (loading) return const Center(child: CircularProgressIndicator());
    if (error != null) {
      final t = Theme.of(context);
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Icon(Icons.cloud_off, size: 40, color: t.colorScheme.error),
            const SizedBox(height: 12),
            Text(error!, textAlign: TextAlign.center),
            const SizedBox(height: 12),
            FilledButton.tonal(onPressed: onRetry, child: const Text('もう一度')),
          ]),
        ),
      );
    }
    return child;
  }
}

/// 一覧画面の状態（読み込みと失敗の保持）
mixin Loadable<T extends StatefulWidget> on State<T> {
  bool loading = true;
  String? loadError;

  Future<void> load(Future<void> Function() body) async {
    setState(() {
      loading = true;
      loadError = null;
    });
    try {
      await body();
    } catch (e) {
      if (mounted) setState(() => loadError = e.toString());
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }
}
