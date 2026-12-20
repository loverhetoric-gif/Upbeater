import 'package:flutter/material.dart';

import '../console_service.dart';
import '../core/testflight_settings.dart';

/// 設定の画面の「TestFlight の送り方」：まとめ送りの待ち時間（全体の既定・アプリごとの上書き）と、アプリごとの「今すぐ TestFlight へ送る」。
/// 値は Hub を通って Runner の Mac の設定に入り、次の送り判定から使われる
class TestflightSection extends StatefulWidget {
  const TestflightSection({super.key, required this.service, required this.repos});
  final ConsoleService service;

  /// アプリのリポジトリ（owner/name）
  final List<String> repos;

  @override
  State<TestflightSection> createState() => _TestflightSectionState();
}

class _TestflightSectionState extends State<TestflightSection> {
  TestflightSettings? _s;
  String? _loadError;
  final Map<String, String> _notes = {};
  final Map<String, bool> _noteIsError = {};
  final Set<String> _busy = {};

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final s = await widget.service.fetchTestflightSettings();
      if (mounted) {
        setState(() {
          _s = s;
          _loadError = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _loadError = '$e');
    }
  }

  void _note(String key, String text, {bool error = false}) {
    if (!mounted) return;
    setState(() {
      _notes[key] = text;
      _noteIsError[key] = error;
    });
  }

  Future<void> _run(String key, Future<void> Function() f) async {
    setState(() => _busy.add(key));
    try {
      await f();
    } catch (e) {
      _note(key, '$e', error: true);
    } finally {
      if (mounted) setState(() => _busy.remove(key));
    }
  }

  Future<void> _save(String key, int? quiet, int? maxWait, {String? repo}) async {
    final err = validateWait(quiet, maxWait);
    if (err != null) return _note(key, err, error: true);
    await _run(key, () async {
      final s = await widget.service.setTestflightWait(TestflightWait(quiet!, maxWait!), repo: repo);
      if (mounted) setState(() => _s = s);
      _note(key, '保存しました。次の送り判定から使います');
    });
  }

  Future<void> _reset(String repo) => _run(repo, () async {
        final s = await widget.service.clearTestflightWait(repo);
        if (mounted) setState(() => _s = s);
        _note(repo, '全体の既定に戻しました');
      });

  Future<void> _sendNow(String repo) => _run('send:$repo', () async {
        final r = await widget.service.sendTestflightNow(repo);
        _note('send:$repo', sendNowMessage(r));
      });

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final s = _s;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Text('TestFlight の送り方', style: t.textTheme.titleMedium),
      const SizedBox(height: 8),
      Text(
        'main への取り込みが落ち着いてから、まとめて TestFlight へ送ります。「静けさの待ち」は最後の取り込みからの静かな時間、'
        '「最長の待ち」は一番古い未送信からの上限です（静けさ 0〜240 分・最長 10〜1440 分）。送り判定は 10 分ごとです。',
        style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant),
      ),
      const SizedBox(height: 12),
      if (_loadError != null)
        Text('設定を読み込めませんでした：$_loadError', style: TextStyle(color: t.colorScheme.error))
      else if (s == null)
        const Padding(padding: EdgeInsets.all(8), child: Center(child: CircularProgressIndicator(strokeWidth: 2.2)))
      else ...[
        _WaitEditor(
          key: ValueKey('default-${s.defaults.quietMinutes}-${s.defaults.maxWaitMinutes}'),
          title: '全体の既定',
          initial: s.defaults,
          busy: _busy.contains('default'),
          note: _notes['default'],
          noteIsError: _noteIsError['default'] == true,
          onSave: (q, m) => _save('default', q, m),
        ),
        const SizedBox(height: 12),
        LayoutBuilder(builder: (context, c) {
          // 広い画面（タブレット・PC）では 2 列
          final cols = c.maxWidth >= 720 ? 2 : 1;
          final w = (c.maxWidth - (cols - 1) * 12) / cols;
          return Wrap(spacing: 12, runSpacing: 12, children: [
            for (final repo in widget.repos) SizedBox(width: w, child: _appCard(context, s, repo)),
          ]);
        }),
      ],
    ]);
  }

  Widget _appCard(BuildContext context, TestflightSettings s, String repo) {
    final t = Theme.of(context);
    final o = s.overrideFor(repo);
    final w = o ?? s.defaults;
    final sendKey = 'send:$repo';
    return _WaitEditor(
      key: ValueKey('$repo-${w.quietMinutes}-${w.maxWaitMinutes}-${o != null}'),
      title: repo,
      subtitle: o != null ? 'このアプリだけの設定' : '全体の既定を使っています',
      initial: w,
      busy: _busy.contains(repo),
      note: _notes[repo],
      noteIsError: _noteIsError[repo] == true,
      onSave: (q, m) => _save(repo, q, m, repo: repo),
      onReset: o != null ? () => _reset(repo) : null,
      footer: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        const SizedBox(height: 8),
        FilledButton.tonalIcon(
          onPressed: _busy.contains(sendKey) ? null : () => _sendNow(repo),
          icon: _busy.contains(sendKey) ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2.2)) : const Icon(Icons.send_outlined),
          label: const Text('今すぐ TestFlight へ送る'),
        ),
        if (_notes[sendKey] != null) ...[
          const SizedBox(height: 6),
          Text(_notes[sendKey]!, style: TextStyle(color: _noteIsError[sendKey] == true ? t.colorScheme.error : const Color(0xFF1E8E5A))),
        ],
      ]),
    );
  }
}

/// 静けさ・最長の 2 つの分の入力と保存
class _WaitEditor extends StatefulWidget {
  const _WaitEditor({super.key, required this.title, this.subtitle, required this.initial, required this.busy, required this.onSave, this.onReset, this.note, this.noteIsError = false, this.footer});
  final String title;
  final String? subtitle;
  final TestflightWait initial;
  final bool busy;
  final void Function(int? quiet, int? maxWait) onSave;
  final VoidCallback? onReset;
  final String? note;
  final bool noteIsError;
  final Widget? footer;

  @override
  State<_WaitEditor> createState() => _WaitEditorState();
}

class _WaitEditorState extends State<_WaitEditor> {
  late final _quiet = TextEditingController(text: '${widget.initial.quietMinutes}');
  late final _max = TextEditingController(text: '${widget.initial.maxWaitMinutes}');

  @override
  void dispose() {
    _quiet.dispose();
    _max.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    Widget field(TextEditingController c, String label) => Expanded(
          child: TextField(
            controller: c,
            keyboardType: TextInputType.number,
            decoration: InputDecoration(labelText: label, suffixText: '分', isDense: true),
          ),
        );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: t.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: t.colorScheme.outlineVariant),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(widget.title, style: t.textTheme.titleSmall, overflow: TextOverflow.ellipsis),
          if (widget.subtitle != null) Text(widget.subtitle!, style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant)),
          const SizedBox(height: 8),
          Row(children: [field(_quiet, '静けさの待ち'), const SizedBox(width: 12), field(_max, '最長の待ち')]),
          const SizedBox(height: 8),
          Wrap(spacing: 8, runSpacing: 8, children: [
            OutlinedButton(
              onPressed: widget.busy ? null : () => widget.onSave(int.tryParse(_quiet.text.trim()), int.tryParse(_max.text.trim())),
              child: const Text('保存'),
            ),
            if (widget.onReset != null) TextButton(onPressed: widget.busy ? null : widget.onReset, child: const Text('全体の既定に戻す')),
          ]),
          if (widget.note != null) ...[
            const SizedBox(height: 6),
            Text(widget.note!, style: TextStyle(color: widget.noteIsError ? t.colorScheme.error : const Color(0xFF1E8E5A))),
          ],
          if (widget.footer != null) widget.footer!,
        ]),
      ),
    );
  }
}
