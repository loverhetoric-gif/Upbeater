import 'package:flutter/material.dart';

import '../app_service.dart';
import '../console_service.dart';
import '../core/console_models.dart';
import '../core/notification_logic.dart';
import '../core/operation_labels.dart';
import '../natural_tune_service.dart';
import '../notification_service.dart';
import '../push_service.dart';
import 'console_attention_screen.dart';
import 'console_common.dart';
import 'console_distribution_screen.dart';
import 'home_screen.dart';
import 'theme.dart';

/// 管理の設定：Hub の URL と接続コード（一回限り・15 分）。
/// コードは Claude（MCP のツール create_console_code）か管理 API で発行する。
/// 引き換えで得た接続トークンは端末の安全な保管場所に保存され、画面には出ない。
/// 通知の設定（分類ごとのオン／オフ、テスト通知）もここに置く
class ConsoleSettingsScreen extends StatefulWidget {
  const ConsoleSettingsScreen({super.key, required this.service, this.notifications, this.notificationSink, this.push, this.receiver});

  /// この端末への配布（iOS には無い）
  final AppService? receiver;

  /// プッシュ通知（APNs）の登録役（テスト用に差し替えられる）
  final PushRegistrar? push;
  final ConsoleService service;

  /// 通知設定（テスト用に差し替えられる。既定は接続と同じ保管場所を使う）
  final NotificationSettings? notifications;

  /// 通知の送信口（テスト用に差し替えられる）
  final NotificationSink? notificationSink;

  @override
  State<ConsoleSettingsScreen> createState() => _ConsoleSettingsScreenState();
}

class _ConsoleSettingsScreenState extends State<ConsoleSettingsScreen> {
  late final _url = TextEditingController(text: widget.service.hubUrl);
  final _code = TextEditingController();
  late final NotificationSettings _notifications = widget.notifications ?? NotificationSettings(widget.service.secrets);
  late final NotificationSink _sink = widget.notificationSink ?? LocalNotificationSink();
  late final PushRegistrar _push = widget.push ?? PushRegistrar(service: widget.service, sink: _sink);
  bool? _pushRegistered;
  bool _busy = false;
  List<RepoItem> _repos = const [];
  ServerNotifyState? _server;
  String? _serverError;
  String? _message;
  bool _messageIsError = false;

  @override
  void initState() {
    super.initState();
    _notifications.load().then((_) {
      if (mounted) setState(() {});
    });
    _loadServerNotify();
    _push.isRegistered().then((v) {
      if (mounted) setState(() => _pushRegistered = v);
    });
  }

  Future<void> _registerPush() async {
    setState(() => _busy = true);
    final r = await _push.register();
    if (!mounted) return;
    setState(() {
      _busy = false;
      _pushRegistered = r.ok;
      _message = switch (r.status) {
        PushStatus.registered => 'この端末を、完了通知の受け取り先に登録しました',
        PushStatus.unsupported => 'この端末は、Hub からのプッシュ通知の対象外です',
        PushStatus.failed => '登録できませんでした：${r.message ?? ''}',
      };
      _messageIsError = !r.ok;
    });
  }

  /// リポジトリごとの完了通知（マージ・公開・TestFlight）の設定を読む
  Future<void> _loadServerNotify() async {
    if (!widget.service.configured) return;
    try {
      final repos = await widget.service.fetchRepos();
      final server = await widget.service.fetchNotifySettings();
      if (mounted) {
        setState(() {
          _repos = repos;
          _server = server;
          _serverError = null;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _serverError = '$e');
    }
  }

  Future<void> _toggleServer(String repo, String kind, bool value) async {
    final server = _server;
    if (server == null) return;
    final cur = server.of(repo);
    final next = switch (kind) {
      'merge' => cur.merge == value ? cur : cur.copyWith(merge: value),
      'deploy' => cur.deploy == value ? cur : cur.copyWith(deploy: value),
      _ => cur.testflight == value ? cur : cur.copyWith(testflight: value),
    };
    setState(() => _server = ServerNotifyState(deliveryConfigured: server.deliveryConfigured, repos: {...server.repos, repo.toLowerCase(): next}));
    try {
      await widget.service.setNotifySetting(repo, kind, value);
    } catch (e) {
      if (mounted) {
        setState(() {
          _message = '通知の設定を保存できませんでした：$e';
          _messageIsError = true;
        });
      }
      await _loadServerNotify();
    }
  }

  @override
  void dispose() {
    _url.dispose();
    _code.dispose();
    super.dispose();
  }

  Future<void> _sendTestNotification() async {
    try {
      await _sink.requestPermission();
      await _sink.show(category: NotifyCategory.runCompleted, id: 1, title: 'Upbeater：テスト通知', body: '実行や配布が完了すると、このように知らせます');
      if (mounted) {
        setState(() {
          _message = 'テスト通知を送りました';
          _messageIsError = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _message = 'テスト通知を送れませんでした：$e';
          _messageIsError = true;
        });
      }
    }
  }

  Future<void> _connect() async {
    setState(() {
      _busy = true;
      _message = null;
    });
    try {
      await widget.service.connectWithCode(hubUrl: _url.text, code: _code.text);
      _code.clear();
      final repos = await widget.service.fetchRepos();
      if (mounted) {
        setState(() {
          _message = '接続できました（リポジトリ ${repos.length} 件）';
          _messageIsError = false;
        });
        await _loadServerNotify();
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _message = '$e';
          _messageIsError = true;
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _go(Widget screen) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => screen));

  Widget _switch(String title, String? sub, bool value, ValueChanged<bool> onChanged) => SwitchListTile(
        contentPadding: EdgeInsets.zero,
        title: Text(title),
        subtitle: sub == null ? null : Text(sub, style: Theme.of(context).textTheme.bodySmall!.copyWith(color: Theme.of(context).muted)),
        value: value,
        onChanged: onChanged,
      );

  Widget _category(String title, String sub, NotifyCategory c) => _switch(title, sub, _notifications.isEnabled(c), (v) async {
        await _notifications.setCategory(c, v);
        if (v) await _sink.requestPermission();
        if (mounted) setState(() {});
      });

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final sub = t.textTheme.bodySmall!.copyWith(color: t.muted);
    final configured = widget.service.configured;
    final receiver = widget.receiver;
    return Scaffold(
      appBar: AppBar(title: const Text('設定')),
      body: ReadingColumn(children: [
        if (configured) ...[
          LinkLine(title: '要対応', sub: '人の判断が要る失敗の残り', onTap: () => _go(ConsoleAttentionScreen(service: widget.service))),
          LinkLine(title: '配布', sub: 'アプリごとの最新のバージョンと、端末に入っているバージョン', onTap: () => _go(ConsoleDistributionScreen(service: widget.service))),
        ],
        if (receiver != null) LinkLine(title: 'この端末への配布', sub: 'この端末に入れるアプリの更新', onTap: () => _go(ReceiverScreen(service: receiver))),
        const SectionLine('Hub への接続'),
        if (configured) Text('接続済みです（${widget.service.hubUrl}）', style: t.textTheme.bodyMedium),
        Text('Claude で発行した接続コードを入力してください。コードは一回限りで、15 分で失効します。', style: sub),
        const SizedBox(height: 12),
        TextField(
          controller: _url,
          keyboardType: TextInputType.url,
          autocorrect: false,
          decoration: const InputDecoration(labelText: 'Hub の URL', hintText: 'https://upbeater.loverhetoric.com'),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _code,
          textCapitalization: TextCapitalization.characters,
          autocorrect: false,
          decoration: const InputDecoration(labelText: '接続コード', hintText: 'XXXXX-XXXXX'),
        ),
        const SizedBox(height: Space.s),
        Wrap(spacing: Space.m, children: [
          LineButton(label: '接続する', onPressed: _busy ? null : _connect),
          if (configured)
            LineButton(
              label: '接続を解除',
              onPressed: _busy
                  ? null
                  : () async {
                      await widget.service.clearToken();
                      if (mounted) {
                        setState(() {
                          _message = '接続を解除しました';
                          _messageIsError = false;
                        });
                      }
                    },
            ),
        ]),
        if (_message != null) TimeLine(lead: '', mark: _messageIsError ? t.alertMark : null, child: Text(_message!, style: t.textTheme.bodyMedium)),
        const SectionLine('通知'),
        Text('アプリを開いている間の確認と、iOS のバックグラウンド更新で知らせます。バックグラウンド更新の間隔は OS が決めるため、終わってから通知まで時間が空くことがあります。', style: sub),
        _category('実行の完了', '成功・失敗のどちらも知らせます', NotifyCategory.runCompleted),
        _category('配布の完了', '新しいバージョンの用意・端末への導入・TestFlight への送信', NotifyCategory.distribution),
        _category('要対応の発生', '人の判断が要る失敗が出た時', NotifyCategory.attention),
        LineButton(label: 'テスト通知を送る', onPressed: _sendTestNotification),
        if (configured) ...[
          const SectionLine('Hub からの通知'),
          Text('マージ・公開・TestFlight への提出が終わると、Hub から iPhone と Mac の両方へ知らせます。設定の無いリポジトリは、すべてオンです。', style: sub),
          const SizedBox(height: Space.s),
          Text(_pushRegistered == true ? 'この端末は、アプリを閉じていても通知を受け取れます' : 'この端末は、まだ通知の受け取り先に登録されていません', style: t.textTheme.bodyMedium),
          LineButton(label: _pushRegistered == true ? '登録をやり直す' : 'この端末を登録する', onPressed: _busy ? null : _registerPush),
          if (_server != null && !_server!.deliveryConfigured) Text('Hub の通知の送り先が未設定のため、いまはアプリ自身の確認だけで知らせます。', style: t.textTheme.bodyMedium),
          if (_serverError != null)
            Text('設定を読み込めませんでした：$_serverError', style: t.textTheme.bodyMedium)
          else if (_server == null)
            Text('読み込んでいます', style: sub)
          else
            for (final r in _repos) ..._repoNotify(t, r.fullName),
        ],
        const SectionLine('動作の最適化（NATURAL TUNE.）'),
        Text(
          'いまは「${NaturalTuneScope.levelOf(context).label}」です。端末のメモリ・CPU・発熱・節電の状態から自動で決めます。'
          '「省」と、端末の「視差効果を減らす」「アニメーションを削除」が有効な時は、起動の演出と画面の切り替えの動きを止めます。端末の情報は外に送りません。',
          style: sub,
        ),
      ]),
    );
  }

  List<Widget> _repoNotify(ThemeData t, String repo) {
    final n = _server!.of(repo);
    return [
      Padding(padding: const EdgeInsets.only(top: Space.m), child: Text(repoDisplayName(repo), style: t.textTheme.bodyLarge)),
      _switch('マージ', null, n.merge, (v) => _toggleServer(repo, 'merge', v)),
      _switch('公開', null, n.deploy, (v) => _toggleServer(repo, 'deploy', v)),
      _switch('TestFlight', null, n.testflight, (v) => _toggleServer(repo, 'testflight', v)),
      Divider(height: 1, color: t.rule),
    ];
  }
}
