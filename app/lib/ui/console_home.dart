import 'package:flutter/material.dart';
import 'package:local_auth/local_auth.dart';

import '../app_service.dart';
import '../console_service.dart';
import '../notification_service.dart';
import 'case_home.dart';

/// 管理画面の入口。Face ID（生体認証）で開く。
/// 認証のモジュールが無い・登録が無い端末では、その旨を出してから入る（v1 の割り切り。
/// トークン自体は OS の安全な保管場所にあり、認証なしでは取り出せない端末が大半）
class ConsoleLockGate extends StatefulWidget {
  const ConsoleLockGate({super.key, required this.service, this.authenticator, this.notifier, this.receiver, this.opened});
  final ConsoleService service;

  /// この端末への配布（iOS には無い）
  final AppService? receiver;

  /// 通知を押して開く実行の番号
  final ValueNotifier<String?>? opened;

  /// テスト用に差し替えられる認証関数（null なら local_auth を使う）
  final Future<bool> Function()? authenticator;

  /// 完了通知の確認役（null なら通知の定期確認をしない）
  final ConsoleNotifier? notifier;

  @override
  State<ConsoleLockGate> createState() => _ConsoleLockGateState();
}

class _ConsoleLockGateState extends State<ConsoleLockGate> {
  bool _unlocked = false;
  bool _checking = true;
  String? _note;

  @override
  void initState() {
    super.initState();
    _tryAuth();
  }

  Future<bool> _authenticate() async {
    if (widget.authenticator != null) return widget.authenticator!();
    final auth = LocalAuthentication();
    final supported = await auth.isDeviceSupported();
    if (!supported) return true; // 認証の仕組み自体が無い端末（Mac の一部など）はそのまま
    final available = await auth.canCheckBiometrics;
    if (!available) {
      _note = '生体認証が登録されていません。端末の設定で Face ID を登録すると、次回から認証が必要になります';
      return true;
    }
    return auth.authenticate(
      localizedReason: 'Upbeater を開きます',
      options: const AuthenticationOptions(stickyAuth: true, biometricOnly: false),
    );
  }

  Future<void> _tryAuth() async {
    setState(() => _checking = true);
    var ok = false;
    try {
      ok = await _authenticate();
    } catch (_) {
      ok = false;
    }
    if (mounted) {
      setState(() {
        _unlocked = ok;
        _checking = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_unlocked) return CaseHome(service: widget.service, note: _note, notifier: widget.notifier, receiver: widget.receiver, opened: widget.opened);
    return Scaffold(
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Icon(Icons.lock_outline, size: 44),
            const SizedBox(height: 12),
            Text(_checking ? '認証しています…' : 'ロックされています'),
            const SizedBox(height: 16),
            if (!_checking) FilledButton.icon(onPressed: _tryAuth, icon: const Icon(Icons.fingerprint), label: const Text('Face ID で開く')),
          ]),
        ),
      ),
    );
  }
}
