import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/console_models.dart';
import '../core/operation_labels.dart';
import '../core/timeline_models.dart';
import 'console_common.dart';
import 'theme.dart';

/// 配布：リポジトリごとの最新のバージョンと、端末ごとに入っているバージョン（設定から開く）
class ConsoleDistributionScreen extends StatefulWidget {
  const ConsoleDistributionScreen({super.key, required this.service});
  final ConsoleService service;

  @override
  State<ConsoleDistributionScreen> createState() => _ConsoleDistributionScreenState();
}

class _ConsoleDistributionScreenState extends State<ConsoleDistributionScreen> with Loadable {
  List<RepoItem> _repos = [];
  final Map<String, InstallStatus> _statuses = {};
  List<DeviceItem> _devices = [];

  @override
  void initState() {
    super.initState();
    _reload();
  }

  Future<void> _reload() => load(() async {
        if (!widget.service.configured) return;
        _repos = await widget.service.fetchRepos();
        _devices = await widget.service.fetchDevices();
        _statuses.clear();
        for (final repo in _repos) {
          try {
            _statuses[repo.fullName] = await widget.service.fetchInstallStatus(repo.fullName);
          } catch (_) {
            // 1つの repo の失敗で全体を落とさない（カード側で未取得として出す）
          }
        }
      });

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final now = DateTime.now();
    return Scaffold(
      appBar: AppBar(title: const Text('配布')),
      body: LoadView(
        loading: loading && _repos.isEmpty,
        error: _repos.isEmpty ? loadError : null,
        configured: widget.service.configured,
        onRetry: _reload,
        child: ReadingColumn(onRefresh: _reload, children: [
          if (_repos.isEmpty) const Text('登録されているリポジトリがありません'),
          for (final repo in _repos) ..._repo(t, repo, _statuses[repo.fullName], now),
          const SectionLine('登録している端末'),
          if (_devices.isEmpty) const Text('登録している端末がありません'),
          for (final d in _devices)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: Space.s),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(d.name, style: t.textTheme.bodyMedium),
                Text('${platformName(d.os)}　最後に確かめたのは ${_when(d.lastSeenAt, now)}', style: t.textTheme.bodySmall!.copyWith(color: t.muted)),
              ]),
            ),
        ]),
      ),
    );
  }

  String _when(DateTime? at, DateTime now) => at == null ? '記録なし' : whenLabel(at, now);

  List<String> _platforms(InstallStatus s) => ({for (final r in s.releases) r.platform, for (final d in s.devices) d.os}).toList()..sort();

  List<Widget> _repo(ThemeData t, RepoItem repo, InstallStatus? s, DateTime now) {
    final sub = t.textTheme.bodySmall!.copyWith(color: t.muted);
    return [
      SectionLine(repo.paused ? '${repoDisplayName(repo.fullName)}　配布を止めています' : repoDisplayName(repo.fullName)),
      if (s == null)
        const Text('配布の状況を読み込めませんでした')
      else ...[
        for (final p in _platforms(s))
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(
                s.latestReady(p) == null ? '${platformName(p)}：配布できるバージョンがありません' : '${platformName(p)}：最新は通番 ${s.latestReady(p)!.seq}（${_when(s.latestReady(p)!.createdAt, now)}）',
                style: t.textTheme.bodyMedium,
              ),
              if (_notes(s.settingOf(p)).isNotEmpty) Text(_notes(s.settingOf(p)), style: sub),
            ]),
          ),
        if (s.devices.isEmpty) Text('入れたという報告がまだありません', style: sub),
        for (final d in s.devices)
          Padding(
            padding: const EdgeInsets.only(top: 6, left: Space.m),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${d.device}：通番 ${d.seq}。${installSentence(d.status)}', style: t.textTheme.bodyMedium),
              if (d.message != null) Text(d.message!, style: t.textTheme.bodyMedium),
              Text([_when(d.updatedAt, now), if (!d.targeted) '配布先の指定外'].join('　'), style: sub),
            ]),
          ),
      ],
    ];
  }

  String _notes(DistSetting? s) => [
        if (s?.paused == true) '配布を止めています',
        if (s?.pinnedSeq != null) '通番 ${s!.pinnedSeq} に固定しています',
        if (s?.staged == true) '一部の端末から順に配っています',
      ].join('　');
}

String platformName(String p) => switch (p) { 'ios' => 'iPhone・iPad', 'macos' => 'Mac', 'android' => 'Android', 'windows' => 'Windows', 'linux' => 'Linux', _ => p };
