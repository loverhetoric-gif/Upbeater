/// 完了通知（APNs）：この端末（iPhone・Mac）のデバイストークンを取り、Hub に登録する。
/// 登録した端末へは、アプリを閉じていても Hub から Apple のプッシュ通知で届く。
///
/// - 通知の許可を求める → ネイティブ（AppDelegate）に APNs への登録を頼んでトークンを受け取る → Hub の
///   MCP の道具 register_push_device に送る
/// - トークンは端末の安全な保管場所（SecretStore）に保存する。登録済みかどうかが、ポーリング通知との二重防止の判断になる
/// - Android・Linux・Windows では何もしない（APNs の対象外）
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

import 'console_service.dart';
import 'core/state.dart';
import 'notification_service.dart';

const pushChannelName = 'upbeater/push';
const pushOpenedChannelName = 'upbeater/push_opened';
const pushBundleId = 'com.upbeater.upbeater';
const _tokenKey = pushTokenKey;

enum PushStatus {
  /// 登録できた
  registered,

  /// この端末は APNs の対象外（Android など）
  unsupported,

  /// 通知の許可が無い・トークンを取れなかった・Hub に登録できなかった
  failed,
}

class PushResult {
  const PushResult(this.status, [this.message]);
  final PushStatus status;
  final String? message;
  bool get ok => status == PushStatus.registered;
}

/// 通知を押した時に、どの実行の通知かを受け取る。値は OS の側（AppDelegate）が持ち、取りに行くと 1 回だけ返る
class PushOpened {
  PushOpened(this.opened, {MethodChannel? channel}) : _channel = channel ?? const MethodChannel(pushOpenedChannelName);
  final ValueNotifier<String?> opened;
  final MethodChannel _channel;

  Future<void> start() async {
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'opened') await take();
    });
    await take();
  }

  Future<void> take() async {
    try {
      final id = await _channel.invokeMethod<String>('takeOpened');
      if (id != null && id.isNotEmpty) opened.value = id;
    } on MissingPluginException {
      // Android など、プッシュ通知の対象外の端末
    } on PlatformException {
      // 取れなくても、最初の画面から探せる
    }
  }
}

class PushRegistrar {
  PushRegistrar({required this.service, required this.sink, MethodChannel? channel, bool? supported, bool? releaseMode, this.timeout = const Duration(seconds: 20)})
      : _channel = channel ?? const MethodChannel(pushChannelName),
        _supported = supported ?? (Platform.isIOS || Platform.isMacOS),
        _releaseMode = releaseMode ?? kReleaseMode;

  final ConsoleService service;
  final NotificationSink sink;
  final MethodChannel _channel;
  final bool _supported;
  final bool _releaseMode;
  final Duration timeout;

  SecretStore get _store => service.secrets;

  /// この端末が Hub に登録済みか（二重の通知を避ける判断に使う）
  Future<bool> isRegistered() => isPushRegistered(_store);

  /// 許可を求め、トークンを取り、Hub に登録する。失敗しても例外は出さず、結果で返す
  Future<PushResult> register() async {
    if (!_supported) return const PushResult(PushStatus.unsupported);
    if (!service.configured) return const PushResult(PushStatus.failed, 'Hub に接続してから、もう一度お試しください');
    try {
      await sink.requestPermission();
      final raw = await _channel.invokeMapMethod<String, dynamic>('getToken').timeout(timeout);
      final token = (raw?['token'] as String?)?.toLowerCase() ?? '';
      if (token.isEmpty) return const PushResult(PushStatus.failed, '端末の登録番号を取れませんでした');
      await service.registerPushDevice(token: token, platform: Platform.isMacOS ? 'macos' : 'ios', environment: environmentOf(raw?['environment'] as String?));
      await _store.write(_tokenKey, token);
      return const PushResult(PushStatus.registered);
    } on TimeoutException {
      return const PushResult(PushStatus.failed, '端末の登録番号を取れませんでした（時間切れ）');
    } on PlatformException catch (e) {
      return PushResult(PushStatus.failed, 'この端末で通知を登録できませんでした：${e.message ?? e.code}');
    } catch (e) {
      return PushResult(PushStatus.failed, '$e');
    }
  }

  /// 署名の aps-environment（ネイティブが返す）を優先し、無ければビルドの種類で決める
  /// （リリースビルド＝TestFlight・App Store は production、それ以外は sandbox）
  String environmentOf(String? native) {
    if (native == 'production') return 'production';
    if (native == 'development') return 'sandbox';
    return _releaseMode ? 'production' : 'sandbox';
  }

  /// 通知をやめる：Hub の登録を解除し、保存したトークンを消す
  Future<void> unregister() async {
    final token = await _store.read(_tokenKey);
    if (token == null || token.isEmpty) return;
    try {
      await service.unregisterPushDevice(token);
    } catch (_) {
      // 解除できなくても保存したトークンは消す（Hub 側は、Apple が無効と返した時点で止まる）
    }
    await _store.delete(_tokenKey);
  }
}
