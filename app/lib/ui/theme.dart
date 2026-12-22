import 'package:flutter/material.dart';

/// LOVE rhetoric のブランド色（正本：love-rhetoric-brand の tokens/brand.json）
/// 墨・白・生成り・朱 2 色。朱は白地用と黒地用で明るさを変え、句点・印の丸・強調の 1 点にだけ使う
class Brand {
  static const ink = Color(0xFF141414);
  static const white = Color(0xFFFAFAFA);
  static const paper = Color(0xFFF4F2EE);
  static const vermilionLight = Color(0xFFC8321E);
  static const vermilionDark = Color(0xFFD3341F);

  /// 実行中の印（RhetoricISM の tokens：statusWorking）
  static const workingLight = Color(0xFF5E7590);
  static const workingDark = Color(0xFF6E8299);
}

/// 印の色。朱は失敗と最優先だけ、青は実行中だけ。文字には使わず、点と線に使う（黒地の朱は文字のコントラストに足りないため）
extension MarkColors on ThemeData {
  Color get alertMark => colorScheme.secondary;
  Color get workingMark => brightness == Brightness.dark ? Brand.workingDark : Brand.workingLight;
  Color get rule => colorScheme.outlineVariant;
  Color get muted => colorScheme.onSurfaceVariant;
}

/// 余白（RhetoricISM の tokens：space）
class Space {
  static const xs = 4.0, s = 8.0, m = 16.0, l = 24.0, xl = 40.0;
}

/// 押せる所の最小の高さ
const kTouch = 44.0;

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

ThemeData buildTheme(Brightness b) {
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
          bodyLarge: TextStyle(fontSize: 17, height: 1.45, color: scheme.onSurface),
          bodyMedium: TextStyle(fontSize: 15, height: 1.6, color: scheme.onSurface),
          bodySmall: TextStyle(fontSize: 13, height: 1.5, color: scheme.onSurface),
          labelMedium: TextStyle(fontSize: 12, height: 1.4, letterSpacing: 0.4, color: scheme.onSurface),
          labelLarge: TextStyle(fontSize: 15, height: 1.4, letterSpacing: 0.2, color: scheme.onSurface),
        ),
    inputDecorationTheme: InputDecorationTheme(
      border: UnderlineInputBorder(borderSide: BorderSide(color: scheme.outline)),
      enabledBorder: UnderlineInputBorder(borderSide: BorderSide(color: scheme.outline)),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(minimumSize: const Size(0, 48), shape: const RoundedRectangleBorder()),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        minimumSize: const Size(kTouch, kTouch),
        foregroundColor: scheme.onSurface,
        shape: const RoundedRectangleBorder(),
        textStyle: const TextStyle(fontSize: 15, letterSpacing: 0.2),
      ),
    ),
    bottomSheetTheme: BottomSheetThemeData(backgroundColor: bg, surfaceTintColor: Colors.transparent, shape: const RoundedRectangleBorder(), elevation: 0),
    dialogTheme: DialogThemeData(backgroundColor: bg, surfaceTintColor: Colors.transparent, shape: const RoundedRectangleBorder()),
    snackBarTheme: SnackBarThemeData(backgroundColor: scheme.onSurface, contentTextStyle: TextStyle(color: bg, fontSize: 15), behavior: SnackBarBehavior.fixed),
    dividerTheme: DividerThemeData(color: scheme.outlineVariant, thickness: 1, space: 1),
    listTileTheme: ListTileThemeData(iconColor: scheme.onSurfaceVariant),
  );
}


/// この端末への配布の状態を文にする
String installSentence(String status) => switch (status) {
      'up_to_date' => '最新のバージョンです',
      'installed' => '新しいバージョンを入れました',
      'downloading' => '新しいバージョンを取得しています',
      'installing' => '新しいバージョンを入れています',
      'deferred' => '入れるのを見合わせています',
      'rolled_back' => '前のバージョンに戻しました',
      'failed' => '入れられませんでした',
      'rejected' => '署名か中身を確かめられず、入れませんでした',
      _ => 'まだ確かめていません',
    };

/// 並べる順（人の判断が要るものを先に）
int installPriority(String status) => switch (status) { 'failed' || 'rejected' => 0, 'deferred' || 'rolled_back' => 1, 'downloading' || 'installing' => 2, _ => 3 };
