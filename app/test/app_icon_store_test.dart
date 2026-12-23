import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:upbeater/core/app_icon_store.dart';

final png = Uint8List.fromList([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

Future<void> settle(AppIconStore s, String repo) async {
  for (var i = 0; i < 50 && s.notifierFor(repo).value == null; i++) {
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
}

void main() {
  late Directory dir;
  setUp(() async => dir = await Directory.systemTemp.createTemp('icons'));
  tearDown(() async => dir.delete(recursive: true));

  test('Hub からアイコンを取り、端末に置いて 2 回目は問い合わせない', () async {
    var calls = 0;
    String? auth;
    String? repoParam;
    final client = MockClient((req) async {
      calls++;
      auth = req.headers['authorization'];
      repoParam = req.url.queryParameters['repo'];
      return http.Response.bytes(png, 200, headers: {'content-type': 'image/png'});
    });
    final a = AppIconStore(httpClient: client, dirProvider: () async => dir)..configure(hubUrl: 'https://hub.test/', token: 'upb_m_x');
    a.notifierFor('Acme/Widget');
    await settle(a, 'acme/widget');
    expect(a.notifierFor('acme/widget').value, png);
    expect(auth, 'Bearer upb_m_x');
    expect(repoParam, 'acme/widget');
    // 新しい取り寄せ役（アプリの再起動に相当）でも、端末の物を使う
    final b = AppIconStore(httpClient: client, dirProvider: () async => dir)..configure(hubUrl: 'https://hub.test', token: 'upb_m_x');
    b.notifierFor('acme/widget');
    await settle(b, 'acme/widget');
    expect(b.notifierFor('acme/widget').value, png);
    expect(calls, 1);
  });

  test('無い時（204）は頭文字のまま、1 時間は頼み直さない', () async {
    var calls = 0;
    final client = MockClient((req) async {
      calls++;
      return http.Response('', 204);
    });
    var now = DateTime(2026, 12, 2, 12);
    final s = AppIconStore(httpClient: client, dirProvider: () async => dir, now: () => now)..configure(hubUrl: 'https://hub.test', token: 't');
    s.notifierFor('a/b');
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(s.notifierFor('a/b').value, isNull);
    expect(calls, 1);
  });

  test('通信できなかった時は、1 分たってから取り直す', () async {
    var now = DateTime(2026, 12, 22, 12);
    var calls = 0;
    final store = AppIconStore(
      httpClient: MockClient((_) async => ++calls == 1 ? throw Exception('圏外') : http.Response.bytes([1, 2, 3], 200, headers: {'content-type': 'image/png'})),
      dirProvider: () async => null,
      now: () => now,
    )..configure(hubUrl: 'https://hub.example', token: 't');
    Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));
    final icon = store.notifierFor('acme/widget');
    await settle();
    store.notifierFor('acme/widget');
    await settle();
    expect((calls, icon.value), (1, null));
    now = now.add(const Duration(minutes: 2));
    store.notifierFor('acme/widget');
    await settle();
    expect(calls, 2);
    expect(icon.value, isNotNull);
  });

  test('接続していない・取り寄せ無効の時は問い合わせない', () async {
    var calls = 0;
    final client = MockClient((req) async {
      calls++;
      return http.Response.bytes(png, 200, headers: {'content-type': 'image/png'});
    });
    final s = AppIconStore(httpClient: client, dirProvider: () async => dir);
    s.notifierFor('a/b');
    final off = AppIconStore(httpClient: client, dirProvider: () async => dir, enabled: false)..configure(hubUrl: 'https://hub.test', token: 't');
    off.notifierFor('a/b');
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(calls, 0);
  });

  test('画像でない応答は使わない', () async {
    final client = MockClient((req) async => http.Response('<html>', 200, headers: {'content-type': 'text/html'}));
    final s = AppIconStore(httpClient: client, dirProvider: () async => dir)..configure(hubUrl: 'https://hub.test', token: 't');
    s.notifierFor('a/b');
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(s.notifierFor('a/b').value, isNull);
  });
}
