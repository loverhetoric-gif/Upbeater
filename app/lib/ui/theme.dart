import 'package:flutter/material.dart';

/// LOVE rhetoric のブランド色（正本：love-rhetoric-brand の tokens/brand.json）
/// 墨・白・生成り・朱 2 色。朱は白地用と黒地用で明るさを変え、句点・印の丸・強調の 1 点にだけ使う
class Brand {
  static const ink = Color(0xFF141414);
  static const white = Color(0xFFFAFAFA);
  static const paper = Color(0xFFF4F2EE);
  static const vermilionLight = Color(0xFFC8321E);
  static const vermilionDark = Color(0xFFD3341F);
}

ColorScheme _brandScheme(Brightness b) {
  final dark = b == Brightness.dark;
  final fg = dark ? Brand.paper : Brand.ink;
  final bg = dark ? Brand.ink : Brand.white;
  final accent = dark ? Brand.vermilionDark : Brand.vermilionLight;
  return ColorScheme(
    brightness: b,
    primary: fg,
    onPrimary: bg,
    primaryContainer: dark ? const Color(0xFF2A2A2A) : Brand.paper,
    onPrimaryContainer: fg,
    secondary: accent,
    onSecondary: Brand.white,
    secondaryContainer: dark ? const Color(0xFF3A1B15) : const Color(0xFFF6DDD7),
    onSecondaryContainer: dark ? Brand.paper : const Color(0xFF5A130A),
    tertiary: accent,
    onTertiary: Brand.white,
    error: accent,
    onError: Brand.white,
    surface: bg,
    onSurface: fg,
    onSurfaceVariant: dark ? const Color(0xFFB4B1AB) : const Color(0xFF5E5C58),
    surfaceContainerLowest: dark ? const Color(0xFF1B1B1B) : Brand.white,
    surfaceContainerLow: dark ? const Color(0xFF202020) : Brand.paper,
    surfaceContainer: dark ? const Color(0xFF262626) : const Color(0xFFEDEAE4),
    outline: dark ? const Color(0xFF6B6963) : const Color(0xFF8C8981),
    outlineVariant: dark ? const Color(0xFF2E2E2E) : const Color(0xFFE2DED6),
  );
}

ThemeData _brandTheme(Brightness b, {double cardRadius = 16}) {
  final scheme = _brandScheme(b);
  final dark = b == Brightness.dark;
  final bg = dark ? Brand.ink : Brand.white;
  return ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: bg,
    appBarTheme: AppBarTheme(
      backgroundColor: bg,
      foregroundColor: scheme.onSurface,
      elevation: 0,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: TextStyle(color: scheme.onSurface, fontSize: 18, fontWeight: FontWeight.w300, letterSpacing: 1.6),
    ),
    // 細く軽い字面（rhetoric の極細に寄せる）。見出しだけ字間をわずかに開ける
    textTheme: ThemeData(brightness: b).textTheme.apply(bodyColor: scheme.onSurface, displayColor: scheme.onSurface).copyWith(
          titleLarge: TextStyle(fontWeight: FontWeight.w300, letterSpacing: 0.6, color: scheme.onSurface),
          titleMedium: TextStyle(fontWeight: FontWeight.w400, letterSpacing: 0.3, color: scheme.onSurface),
          titleSmall: TextStyle(fontWeight: FontWeight.w500, letterSpacing: 0.2, color: scheme.onSurface),
        ),
    cardTheme: CardThemeData(
      elevation: 0,
      color: scheme.surfaceContainerLowest,
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(cardRadius), side: BorderSide(color: scheme.outlineVariant)),
      margin: EdgeInsets.zero,
    ),
    chipTheme: ChipThemeData(
      backgroundColor: scheme.surfaceContainerLow,
      selectedColor: scheme.primaryContainer,
      side: BorderSide(color: scheme.outlineVariant),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(999)),
      labelStyle: TextStyle(color: scheme.onSurface, fontSize: 13),
      secondaryLabelStyle: TextStyle(color: scheme.onPrimaryContainer, fontSize: 13),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: bg,
      indicatorColor: scheme.primaryContainer,
      labelTextStyle: WidgetStatePropertyAll(TextStyle(fontSize: 11, color: scheme.onSurface, letterSpacing: 0.4)),
      iconTheme: WidgetStateProperty.resolveWith((states) => IconThemeData(color: states.contains(WidgetState.selected) ? scheme.onPrimaryContainer : scheme.onSurfaceVariant)),
    ),
    inputDecorationTheme: InputDecorationTheme(
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12)),
      filled: true,
      fillColor: scheme.surfaceContainerLow,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(minimumSize: const Size(0, 48), shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12))),
    ),
    dividerTheme: DividerThemeData(color: scheme.outlineVariant, thickness: 1, space: 1),
    listTileTheme: ListTileThemeData(iconColor: scheme.onSurfaceVariant),
  );
}

ThemeData buildTheme(Brightness b) => _brandTheme(b);

/// 管理画面（コンソール）専用のテーマ。墨の地に生成りの文字、朱（黒地用）は 1 点の強調にだけ使う
ThemeData buildConsoleTheme() => _brandTheme(Brightness.dark, cardRadius: 18);

/// 状態ごとの表示（短く、分析向けの言い方にする）
class StatusStyle {
  const StatusStyle(this.label, this.icon, this.tone);
  final String label;
  final IconData icon;

  /// ok・busy・warn・error・neutral
  final String tone;

  static StatusStyle of(String status) => switch (status) {
        'up_to_date' => const StatusStyle('最新', Icons.check_circle_outline, 'ok'),
        'installed' => const StatusStyle('導入済み', Icons.check_circle, 'ok'),
        'downloading' => const StatusStyle('取得中', Icons.downloading, 'busy'),
        'installing' => const StatusStyle('導入中', Icons.install_desktop, 'busy'),
        'deferred' => const StatusStyle('保留', Icons.schedule, 'warn'),
        'rolled_back' => const StatusStyle('復元済み', Icons.restore, 'warn'),
        'failed' => const StatusStyle('失敗', Icons.error_outline, 'error'),
        'rejected' => const StatusStyle('拒否', Icons.gpp_bad_outlined, 'error'),
        _ => const StatusStyle('未照合', Icons.radio_button_unchecked, 'neutral'),
      };

  /// 並べる順（人の判断が要るものを先に）
  int get priority => switch (tone) {
        'error' => 0,
        'warn' => 1,
        'busy' => 2,
        _ => 3,
      };

  Color color(ColorScheme s) => switch (tone) {
        'ok' => const Color(0xFF1E8E5A),
        'busy' => s.primary,
        'warn' => const Color(0xFFB7791F),
        'error' => s.error,
        _ => s.outline,
      };
}
