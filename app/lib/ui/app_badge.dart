import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../core/app_badge_logic.dart';
import '../core/app_icon_store.dart';
import '../core/operation_labels.dart';

/// リポジトリ（アプリ）のアイコンバッジ。
/// 各アプリ自身のアイコン（Hub から取り寄せる）を出し、取れるまで・無い時は
/// 生成り地＋頭文字モノグラム（英数字は2文字、日本語などは1文字、無い時は「・」）を出す。
/// 実行一覧・詳細・履歴・配布・要対応のすべてで repo 表示には必ずこれを付ける
class AppBadge extends StatelessWidget {
  const AppBadge({super.key, required this.repo, this.size = 40, this.store});

  /// リポジトリのフルネーム（owner/name）。null や空なら「?」
  final String? repo;
  final double size;

  /// アイコンの取り寄せ役（テストで差し替える。既定はアプリ全体で 1 つ）
  final AppIconStore? store;

  @override
  Widget build(BuildContext context) {
    final name = repo ?? '';
    final radius = size * 0.28;
    if (!name.contains('/')) return _monogram(context, name, radius);
    final icons = (store ?? AppIconStore.instance).notifierFor(name);
    return ValueListenableBuilder<Uint8List?>(
      valueListenable: icons,
      builder: (context, bytes, _) {
        if (bytes == null) return _monogram(context, name, radius);
        final px = (size * MediaQuery.devicePixelRatioOf(context)).ceil();
        final scheme = Theme.of(context).colorScheme;
        return Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(radius),
            border: Border.all(color: scheme.outlineVariant, width: 1),
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(radius - 1),
            child: Image.memory(
              bytes,
              width: size,
              height: size,
              fit: BoxFit.cover,
              cacheWidth: px,
              filterQuality: FilterQuality.medium,
              gaplessPlayback: true,
              semanticLabel: repoDisplayName(name),
              errorBuilder: (context, _, _) => _monogram(context, name, radius),
            ),
          ),
        );
      },
    );
  }

  Widget _monogram(BuildContext context, String name, double radius) {
    final scheme = Theme.of(context).colorScheme;
    // ブランド準拠：生成り（黒地では墨より一段明るい面）に墨（黒地では生成り）の頭文字。色の散らしはやめ、細い線で縁取る
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(radius),
        color: scheme.primaryContainer,
        border: Border.all(color: scheme.outlineVariant, width: 1),
      ),
      alignment: Alignment.center,
      child: Text(
        repoMonogram(name),
        style: TextStyle(color: scheme.onPrimaryContainer, fontSize: size * 0.38, fontWeight: FontWeight.w300, letterSpacing: 0.6, height: 1),
      ),
    );
  }
}

/// バッジ＋repo 名（短い名前とフルネームの 2 行）の見出し。repo 表示の標準形
class RepoTitle extends StatelessWidget {
  const RepoTitle({super.key, required this.repo, this.size = 40, this.titleStyle, this.subtitleStyle});
  final String? repo;
  final double size;
  final TextStyle? titleStyle;
  final TextStyle? subtitleStyle;

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    return Row(mainAxisSize: MainAxisSize.min, children: [
      AppBadge(repo: repo, size: size),
      const SizedBox(width: 10),
      Flexible(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
          Text(repoDisplayName(repo), style: titleStyle ?? t.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w700), overflow: TextOverflow.ellipsis),
          if (repo != null && repo!.contains('/'))
            Text(repo!, style: subtitleStyle ?? t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant), overflow: TextOverflow.ellipsis),
        ]),
      ),
    ]);
  }
}
