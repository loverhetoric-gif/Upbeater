// 起動演出（Flutter）の試験。
//  - 最初の 1 コマ（t=0）は地の色だけ（OS の起動画面からの切れ目が出ない）
//  - 完成形は、動きを減らす設定・「省」のとき演出を流さず出る（onFinish はすぐ呼ばれる）
//  - 環境変数 LM_OUT（出力先）・LM_SIZE（例 1280x800）・LM_TIMES（例 0,0.5,4）・LM_TIMELINE（full で全編版。既定は短縮版）があれば、1 コマを PNG に書き出す
//    （tools/launch-motion-compare.mjs が正本の Chrome の描画と並べて比べる）
import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rhetoricism_launch_motion/rhetoric_launch_motion.dart';

Future<ui.Image> _render(double t, String theme, int w, int h) async {
  final rec = ui.PictureRecorder();
  final canvas = Canvas(rec);
  drawRhetoricLaunch(canvas, Size(w.toDouble(), h.toDouble()), riLaunchState(t, theme, Platform.environment['LM_TIMELINE'] == 'full' ? RILaunchTokens.full : RILaunchTokens.short), theme);
  return rec.endRecording().toImage(w, h);
}

void main() {
  test('t=0 は地の色だけ（正本どおり、枠から出る文字の縁のにじみが数画素まで）', () async {
    for (final theme in ['dark', 'light']) {
      final img = await _render(0, theme, 200, 120);
      final data = (await img.toByteData(format: ui.ImageByteFormat.rawStraightRgba))!;
      final g = RILaunchTokens.palette[theme]!.ground;
      var off = 0;
      for (var i = 0; i < data.lengthInBytes; i += 4) {
        if (data.getUint8(i) != (g >> 16) & 0xFF || data.getUint8(i + 1) != (g >> 8) & 0xFF || data.getUint8(i + 2) != g & 0xFF) off++;
      }
      expect(off / (200 * 120), lessThan(0.001));
    }
  });

  testWidgets('動きを減らす設定では完成形を出し、すぐ onFinish を呼ぶ', (tester) async {
    var n = 0;
    await tester.pumpWidget(MediaQuery(
      data: const MediaQueryData(disableAnimations: true),
      child: Directionality(textDirection: TextDirection.ltr, child: RhetoricLaunchMotion(theme: 'light', onFinish: () => n++)),
    ));
    await tester.pump();
    expect(n, 1);
  });

  testWidgets('「省」のときも同じ', (tester) async {
    var n = 0;
    await tester.pumpWidget(Directionality(textDirection: TextDirection.ltr, child: RhetoricLaunchMotion(saver: true, theme: 'dark', onFinish: () => n++)));
    await tester.pump();
    expect(n, 1);
  });

  testWidgets('既定（短縮版）は 3.4 秒で完成し、onFinish は 1 回だけ', (tester) async {
    var n = 0;
    await tester.pumpWidget(Directionality(textDirection: TextDirection.ltr, child: RhetoricLaunchMotion(theme: 'dark', onFinish: () => n++)));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 3300));
    expect(n, 0);
    await tester.pump(const Duration(milliseconds: 200));
    expect(n, 1);
    await tester.pump(const Duration(seconds: 2));
    expect(n, 1);
  });

  testWidgets('全編版は 5.15 秒で完成する', (tester) async {
    var n = 0;
    await tester.pumpWidget(Directionality(
        textDirection: TextDirection.ltr, child: RhetoricLaunchMotion(timeline: RILaunchTokens.full, theme: 'dark', onFinish: () => n++)));
    await tester.pump();
    await tester.pump(const Duration(seconds: 5));
    expect(n, 0);
    await tester.pump(const Duration(milliseconds: 300));
    expect(n, 1);
  });

  testWidgets('演出中のタップで完成形へ飛び、onFinish は 1 回だけ', (tester) async {
    var n = 0;
    await tester.pumpWidget(Directionality(textDirection: TextDirection.ltr, child: RhetoricLaunchMotion(theme: 'light', onFinish: () => n++)));
    await tester.pump(const Duration(milliseconds: 500));
    await tester.tap(find.byType(RhetoricLaunchMotion));
    await tester.pump();
    expect(n, 1);
    await tester.tap(find.byType(RhetoricLaunchMotion));
    await tester.pump(const Duration(seconds: 4));
    expect(n, 1);
  });

  testWidgets('起動画面：完成後 0.4 秒止め、0.3 秒で溶けて onDismiss。準備が済むまでは完成形のまま待つ', (tester) async {
    var gone = 0;
    Widget screen(bool ready) => Directionality(
        textDirection: TextDirection.ltr, child: RhetoricLaunchScreen(isReady: ready, theme: 'dark', onDismiss: () => gone++));
    await tester.pumpWidget(screen(false));
    await tester.pump();
    await tester.pump(const Duration(seconds: 5));
    expect(gone, 0);
    await tester.pumpWidget(screen(true));
    await tester.pump(const Duration(milliseconds: 350));
    expect(gone, 0);
    await tester.pump(const Duration(milliseconds: 100));
    await tester.pump(const Duration(milliseconds: 200));
    expect(gone, 0);
    await tester.pump(const Duration(milliseconds: 150));
    expect(gone, 1);
  });

  test('1 コマを書き出す（環境変数があるとき）', () async {
    final out = Platform.environment['LM_OUT'];
    if (out == null) return;
    final wh = (Platform.environment['LM_SIZE'] ?? '1280x800').split('x').map(int.parse).toList();
    final times = (Platform.environment['LM_TIMES'] ?? '0,5.15').split(',').map(double.parse);
    Directory(out).createSync(recursive: true);
    for (final theme in ['dark', 'light']) {
      for (final t in times) {
        final img = await _render(t, theme, wh[0], wh[1]);
        final png = (await img.toByteData(format: ui.ImageByteFormat.png))!;
        File('$out/flutter_${theme}_$t.png').writeAsBytesSync(png.buffer.asUint8List());
      }
    }
  });
}
