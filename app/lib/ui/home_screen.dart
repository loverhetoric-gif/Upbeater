import 'dart:io';

import 'package:flutter/material.dart';

import '../app_service.dart';
import '../core/state.dart';
import '../core/timeline_models.dart';
import 'console_common.dart';
import 'register_screen.dart';
import 'theme.dart';

String _time(int? ms) => ms == null ? '記録なし' : whenLabel(DateTime.fromMillisecondsSinceEpoch(ms), DateTime.now());

/// この端末への配布（設定から開く。iOS には無い）。登録がまだなら登録の画面を出す
class ReceiverScreen extends StatelessWidget {
  const ReceiverScreen({super.key, required this.service});
  final AppService service;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: service,
        builder: (context, _) => service.registered ? HomeScreen(service: service) : RegisterScreen(service: service, defaultName: Platform.localHostname),
      );
}

/// この端末に入れているアプリと、最後に確かめた時刻
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key, required this.service});
  final AppService service;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: service,
        builder: (context, _) => _apps(context),
      );

  Widget _apps(BuildContext context) {
    final t = Theme.of(context);
    final s = service.state;
    final apps = s.apps.entries.toList()..sort((a, b) => installPriority(a.value.status).compareTo(installPriority(b.value.status)));
    return Scaffold(
      appBar: AppBar(title: const Text('この端末への配布')),
      body: ReadingColumn(onRefresh: service.checkNow, children: [
        Text(s.deviceName ?? 'この端末', style: t.textTheme.bodyLarge),
        Text('最後に確かめたのは ${_time(s.lastCheckAt)}', style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
        LineButton(label: service.busy ? '確かめています' : '今すぐ確かめる', onPressed: service.busy ? null : service.checkNow),
        SwitchListTile(contentPadding: EdgeInsets.zero, title: const Text('Wi-Fi につながっている時だけ取得する'), value: s.wifiOnly, onChanged: service.setWifiOnly),
        if (service.lastError != null) TimeLine(lead: '', mark: t.alertMark, child: Text(service.lastError!, style: t.textTheme.bodyMedium)),
        const SectionLine('入れているアプリ'),
        if (apps.isEmpty) const Text('まだありません。Claude で register_app を実行すると、ここに出ます'),
        for (final e in apps) _app(t, e.value),
      ]),
    );
  }

  Widget _app(ThemeData t, AppState a) => DecoratedBox(
        decoration: BoxDecoration(border: Border(bottom: BorderSide(color: t.rule))),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 12),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(a.name.isEmpty ? '名前の無いアプリ' : a.name, style: t.textTheme.bodyLarge),
            Text(installSentence(a.status), style: t.textTheme.bodyMedium),
            if (a.message != null) Text(a.message!, style: t.textTheme.bodyMedium),
            Text(
              [
                a.currentSeq == 0 ? 'まだ入れていません' : '通番 ${a.currentSeq}',
                if (a.kept.isNotEmpty) '戻せる通番 ${a.kept.map((k) => k.seq).join('・')}',
                '更新 ${_time(a.updatedAt)}',
              ].join('　'),
              style: t.textTheme.bodySmall!.copyWith(color: t.muted, fontFeatures: const [FontFeature.tabularFigures()]),
            ),
          ]),
        ),
      );
}
