/// 各アプリ（リポジトリ）のアイコンの取り寄せと置き場所。
/// - Hub の GET /v1/console/icon?repo=owner/name から取る（管理の接続用トークンで認証）
/// - 取れた画像は端末に 7 日置き、無かった時は 1 時間、通信できなかった時は 1 分は頼み直さない
/// - 同じ repo を同時に頼まない。画面は notifierFor の値が変わると描き直す
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:path_provider/path_provider.dart';

class AppIconStore {
  AppIconStore({http.Client? httpClient, Future<Directory?> Function()? dirProvider, DateTime Function()? now, this.enabled = true})
      : _http = httpClient ?? http.Client(),
        _dirProvider = dirProvider ?? _defaultDir,
        _now = now ?? DateTime.now;

  /// アプリ全体で 1 つ
  /// アプリ全体で 1 つ（flutter test の中では取り寄せない。試験は差し替えた物で行う）
  static final AppIconStore instance = AppIconStore(enabled: !Platform.environment.containsKey('FLUTTER_TEST'));

  /// false なら取り寄せず、常に頭文字を出す
  final bool enabled;

  static const hitTtl = Duration(days: 7);
  static const missTtl = Duration(hours: 1);

  /// 通信できなかった時に、次に取り直すまで
  static const retryAfter = Duration(minutes: 1);
  static const maxBytes = 2 * 1024 * 1024;

  final http.Client _http;
  final Future<Directory?> Function() _dirProvider;
  final DateTime Function() _now;

  String _hubUrl = '';
  String _token = '';
  final Map<String, ValueNotifier<Uint8List?>> _icons = {};
  final Map<String, DateTime> _missUntil = {};
  final Map<String, Future<void>> _pending = {};

  bool get configured => _hubUrl.isNotEmpty && _token.isNotEmpty;

  /// 接続先を設定する（接続が変わったら、覚えている「無かった」を忘れて取り直せるようにする）
  void configure({required String hubUrl, required String token}) {
    final changed = hubUrl != _hubUrl || token != _token;
    _hubUrl = hubUrl.replaceAll(RegExp(r'/+$'), '');
    _token = token;
    if (changed) {
      _missUntil.clear();
      for (final e in _icons.entries) {
        if (enabled && e.value.value == null) unawaited(_load(e.key));
      }
    }
  }

  /// repo のアイコン（無い間は null）。初めて頼まれた時に取り寄せを始める
  ValueListenable<Uint8List?> notifierFor(String repo) {
    final key = repo.trim().toLowerCase();
    final existing = _icons[key];
    if (existing != null) {
      // 取れなかった物は、期限が過ぎたら取り直す
      final until = _missUntil[key];
      if (enabled && existing.value == null && until != null && !_now().isBefore(until)) {
        _missUntil.remove(key);
        unawaited(_load(key));
      }
      return existing;
    }
    final n = ValueNotifier<Uint8List?>(null);
    _icons[key] = n;
    if (enabled && key.contains('/')) unawaited(_load(key));
    return n;
  }

  // 消した物を返さない（返すと自分自身を待ち、いつまでも終わらない）
  Future<void> _load(String key) => _pending[key] ??= _fetch(key).whenComplete(() {
        _pending.remove(key);
      });

  /// 始めた取り寄せが全部終わるまで待つ（試験で、終わったかを時間で決めつけないため）
  @visibleForTesting
  Future<void> settled() async {
    while (_pending.isNotEmpty) {
      await Future.wait(_pending.values.toList());
    }
  }

  static Future<Directory?> _defaultDir() async {
    try {
      final base = await getApplicationSupportDirectory();
      final d = Directory('${base.path}/app_icons');
      if (!await d.exists()) await d.create(recursive: true);
      return d;
    } catch (_) {
      return null;
    }
  }

  String _fileName(String key) => '${sha256.convert(utf8.encode(key)).toString().substring(0, 32)}.img';

  Future<void> _fetch(String key) async {
    final n = _icons[key];
    if (n == null) return;
    // 端末に置いてある物（7 日以内）
    final dir = await _dirProvider();
    final file = dir == null ? null : File('${dir.path}/${_fileName(key)}');
    try {
      if (file != null && await file.exists()) {
        final age = _now().difference(await file.lastModified());
        final bytes = await file.readAsBytes();
        if (bytes.isNotEmpty) n.value = bytes;
        if (age < hitTtl && bytes.isNotEmpty) return;
      }
    } catch (_) {
      // 読めなければ取り直す
    }
    if (!configured) return;
    final until = _missUntil[key];
    if (until != null && _now().isBefore(until)) return;
    try {
      final uri = Uri.parse('$_hubUrl/v1/console/icon').replace(queryParameters: {'repo': key});
      final res = await _http.get(uri, headers: {'authorization': 'Bearer $_token'}).timeout(const Duration(seconds: 20));
      final type = res.headers['content-type'] ?? '';
      if (res.statusCode == 200 && type.startsWith('image/') && res.bodyBytes.isNotEmpty && res.bodyBytes.length <= maxBytes) {
        n.value = res.bodyBytes;
        _missUntil.remove(key);
        try {
          await file?.writeAsBytes(res.bodyBytes, flush: true);
        } catch (_) {
          // 置けなくても表示はできる
        }
        return;
      }
    } catch (_) {
      _missUntil[key] = _now().add(retryAfter);
      return;
    }
    _missUntil[key] = _now().add(missTtl);
  }
}
