import 'package:flutter/material.dart';

import '../app_service.dart';
import '../console_service.dart';
import '../core/console_models.dart';
import '../core/notification_logic.dart';
import '../natural_tune_service.dart';
import '../notification_service.dart';
import '../push_service.dart';
import 'app_badge.dart';
import 'console_attention_screen.dart';
import 'console_distribution_screen.dart';
import 'home_screen.dart';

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

  @override
  Widget build(BuildContext context) {
    final t = Theme.of(context);
    final configured = widget.service.configured;
    final receiver = widget.receiver;
    final links = [
      if (configured) ...[
        _link(Icons.warning_amber_outlined, '要対応', '人の判断が要る失敗の残り', _page('要対応', ConsoleAttentionScreen(service: widget.service))),
        _link(Icons.system_update, '配布', 'アプリごとの最新のバージョンと、端末に入っているバージョン', _page('配布', ConsoleDistributionScreen(service: widget.service))),
      ],
      if (receiver != null) _link(Icons.install_desktop, 'この端末への配布', 'この端末に入れるアプリの更新', ReceiverScreen(service: receiver)),
    ];
    return Scaffold(
      appBar: AppBar(title: const Text('設定')),
      body: ListView(padding: const EdgeInsets.all(16), children: [
      if (links.isNotEmpty) ...[
        Card(clipBehavior: Clip.antiAlias, child: Column(children: links)),
        const SizedBox(height: 24),
      ],
      Text('Hub への接続', style: t.textTheme.titleMedium),
      const SizedBox(height: 12),
      if (configured) ...[
        Row(children: [
          const Icon(Icons.check_circle, color: Color(0xFF1E8E5A), size: 20),
          const SizedBox(width: 8),
          Expanded(child: Text('接続済み（${widget.service.hubUrl}）')),
        ]),
        const SizedBox(height: 16),
      ],
      Text(
        'Claude で発行した接続コードを入力してください。コードは一回限りで、15 分で失効します。',
        style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant),
      ),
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
      const SizedBox(height: 16),
      FilledButton.icon(
        onPressed: _busy ? null : _connect,
        icon: _busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2.2)) : const Icon(Icons.link),
        label: const Text('接続する'),
      ),
      if (_message != null) ...[
        const SizedBox(height: 12),
        Text(_message!, style: TextStyle(color: _messageIsError ? t.colorScheme.error : const Color(0xFF1E8E5A))),
      ],
      if (configured) ...[
        const SizedBox(height: 24),
        OutlinedButton.icon(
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
          icon: const Icon(Icons.link_off),
          label: const Text('接続を解除'),
        ),
      ],
      const SizedBox(height: 32),
      Text('通知', style: t.textTheme.titleMedium),
      const SizedBox(height: 8),
      Text(
        '実行や配布の完了、要対応の発生を知らせます。確認はアプリを開いている間の定期確認と、'
        'iOS のバックグラウンド更新で行います。バックグラウンド更新の間隔は OS が決めるため、'
        '完了してから通知まで時間が空くことがあります。',
        style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant),
      ),
      const SizedBox(height: 8),
      SwitchListTile(
        title: const Text('実行の完了'),
        subtitle: const Text('成功・失敗のどちらも知らせます'),
        value: _notifications.runCompleted,
        onChanged: (v) async {
          await _notifications.setCategory(NotifyCategory.runCompleted, v);
          if (v) await _sink.requestPermission();
          if (mounted) setState(() {});
        },
      ),
      SwitchListTile(
        title: const Text('配布の完了'),
        subtitle: const Text('新しいバージョンの用意・端末への導入・TestFlight 送信'),
        value: _notifications.distribution,
        onChanged: (v) async {
          await _notifications.setCategory(NotifyCategory.distribution, v);
          if (v) await _sink.requestPermission();
          if (mounted) setState(() {});
        },
      ),
      SwitchListTile(
        title: const Text('要対応の発生'),
        subtitle: const Text('人の判断が要る失敗が出たとき'),
        value: _notifications.attention,
        onChanged: (v) async {
          await _notifications.setCategory(NotifyCategory.attention, v);
          if (v) await _sink.requestPermission();
          if (mounted) setState(() {});
        },
      ),
      const SizedBox(height: 8),
      OutlinedButton.icon(
        onPressed: _sendTestNotification,
        icon: const Icon(Icons.notifications_active_outlined),
        label: const Text('テスト通知を送る'),
      ),
      if (configured) ...[
        const SizedBox(height: 32),
        Text('完了通知（リポジトリごと）', style: t.textTheme.titleMedium),
        const SizedBox(height: 8),
        Text(
          'マージ・公開・TestFlight への提出が終わると、Hub から iPhone と Mac の両方へ知らせます。設定の無いリポジトリは、すべてオンです。',
          style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant),
        ),
        const SizedBox(height: 8),
        Row(children: [
          Icon(_pushRegistered == true ? Icons.check_circle : Icons.notifications_off_outlined, size: 20, color: _pushRegistered == true ? const Color(0xFF1E8E5A) : t.colorScheme.onSurfaceVariant),
          const SizedBox(width: 8),
          Expanded(child: Text(_pushRegistered == true ? 'この端末は、アプリを閉じていても通知を受け取れます' : 'この端末は、まだ通知の受け取り先に登録されていません')),
        ]),
        const SizedBox(height: 8),
        OutlinedButton.icon(
          onPressed: _busy ? null : _registerPush,
          icon: const Icon(Icons.phonelink_ring_outlined),
          label: Text(_pushRegistered == true ? '登録をやり直す' : 'この端末を登録する'),
        ),
        if (_server != null && !_server!.deliveryConfigured) ...[
          const SizedBox(height: 8),
          Text('Hub の通知の送り先が未設定のため、いまはアプリ自身の確認だけで知らせます。', style: TextStyle(color: t.colorScheme.error)),
        ],
        const SizedBox(height: 8),
        if (_serverError != null)
          Text('設定を読み込めませんでした：$_serverError', style: TextStyle(color: t.colorScheme.error))
        else if (_server == null)
          const Padding(padding: EdgeInsets.all(8), child: Center(child: CircularProgressIndicator(strokeWidth: 2.2)))
        else
          LayoutBuilder(builder: (context, c) {
            // 広い画面（タブレット・PC）では 2 列にして、縦に長くなりすぎないようにする
            final cols = c.maxWidth >= 720 ? 2 : 1;
            final w = (c.maxWidth - (cols - 1) * 12) / cols;
            return Wrap(spacing: 12, runSpacing: 12, children: [
              for (final r in _repos) SizedBox(width: w, child: _repoNotifyCard(context, r.fullName)),
            ]);
          }),
      ],
      const SizedBox(height: 32),
      Text('動作の最適化（NATURAL TUNE.）', style: t.textTheme.titleMedium),
      const SizedBox(height: 8),
      Text(
        'いまは「${NaturalTuneScope.levelOf(context).label}」です。端末のメモリ・CPU・発熱・節電の状態から自動で決めます。'
        '「省」と、端末の「視差効果を減らす」「アニメーションを削除」が有効な時は、起動の演出と画面の切り替えの動きを止めます。端末の情報は外に送りません。',
        style: t.textTheme.bodySmall?.copyWith(color: t.colorScheme.onSurfaceVariant),
      ),
      ]),
    );
  }

  static Widget _page(String title, Widget body) => Scaffold(appBar: AppBar(title: Text(title)), body: SafeArea(top: false, child: body));

  Widget _link(IconData icon, String title, String sub, Widget page) => ListTile(
        leading: Icon(icon),
        title: Text(title),
        subtitle: Text(sub),
        trailing: const Icon(Icons.chevron_right),
        onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => page)),
      );

  Widget _repoNotifyCard(BuildContext context, String repo) {
    final t = Theme.of(context);
    final n = _server!.of(repo);
    Widget row(String label, String kind, bool value) => SwitchListTile(
          dense: true,
          contentPadding: EdgeInsets.zero,
          title: Text(label),
          value: value,
          onChanged: (v) => _toggleServer(repo, kind, v),
        );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: t.colorScheme.surfaceContainerLow,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: t.colorScheme.outlineVariant),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          RepoTitle(repo: repo, size: 32),
          row('マージ', 'merge', n.merge),
          row('公開', 'deploy', n.deploy),
          row('TestFlight', 'testflight', n.testflight),
        ]),
      ),
    );
  }
}
