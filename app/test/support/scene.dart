import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:upbeater/console_service.dart';
import 'package:upbeater/core/mcp_client.dart';
import 'package:upbeater/core/state.dart';

/// 公開が 18:00 から止まっている場面（hub/test/timeline.test.ts と同じ並び）
int at(int h, int m, {int daysAgo = 0}) {
  final n = DateTime.now();
  return DateTime(n.year, n.month, n.day - daysAgo, h, m).millisecondsSinceEpoch;
}

const appRepo = 'acme/widget';
const failedTest = '公開前の試験「アプリ名を省いた時は、題名から推し量って入れる」が不合格。app が「Widget Pro」のはずが、空（undefined）でした';

Map<String, dynamic> item(int run, String state, int when, String text, {String? change, Map<String, dynamic> more = const {}, String repo = appRepo, String app = 'Widget Pro', String? kind = 'deploy'}) =>
    {'run_id': 'r$run', 'run': run, 'repo': repo, 'app': app, 'kind': kind, 'state': state, 'at': when, 'started_at': when, 'text': text, 'change': change, 'note': null, 'top': false, ...more};

Map<String, dynamic> failure(int total, {String? relation, String detail = failedTest, String next = '直す PR が開いています：#29「試験の待ち方を直す」（下書き）'}) => {
      'what': '公開前の試験が 1 件不合格でした（$total 件中）',
      'detail': '$detail（$total 件中 1 件）',
      'impact': '公開されていません。18:00 に公開した物が動いたままです',
      'relation': relation,
      'next': next,
      'retry': null,
      'fix_prs': [],
      'log': ['FAIL test/orders.test.ts > アプリ名を省いた時は、題名から推し量って入れる', "AssertionError: expected undefined to match object { app: 'Widget Pro' }"],
      'job_id': 'j1',
      'others': [],
    };

Map<String, dynamic> target(int? last, int unsent, List<String> changes, {List<Map<String, dynamic>>? files, String? note}) =>
    {'files': files ?? [{'file': '.upbeater/deploy.yml', 'name': 'deploy', 'default': true}], 'last_at': last, 'unsent': unsent, 'changes': changes, 'note': note};

Map<String, dynamic> scene() => {
      'ok': true,
      'now': at(18, 30),
      'online': true,
      'apps': [
        {'repo': appRepo, 'app': 'Widget Pro', 'deploy': target(at(18, 0), 2, ['見出しをそろえる', '通知を足す']), 'testflight': target(null, 0, [], note: '送った記録がありません')},
        {
          'repo': 'acme/notes',
          'app': 'Notes',
          'deploy': target(at(9, 5), 0, [], note: '前回と同じ内容です', files: [
            {'file': '.upbeater/a.yml', 'name': 'a', 'default': true},
            {'file': '.upbeater/b.yml', 'name': 'b', 'default': false},
          ]),
          'testflight': null,
        },
      ],
      'upcoming': [
        item(13, 'waiting', at(18, 28), 'Widget Pro を TestFlight へ送る', kind: 'testflight', change: '見出しをそろえる', more: {'note': 'Notes の公開が終わると始まります'}),
      ],
      'running': [
        item(12, 'running', at(18, 27), 'Notes を公開している', repo: 'acme/notes', app: 'Notes', change: '検索を速くする', more: {'note': '試験を実行しています'}),
      ],
      'done': [
        item(11, 'failed', at(18, 25), 'Widget Pro を公開できなかった', change: '見出しをそろえる', more: {'failure': failure(4000, relation: '18:11 にも同じ失敗（2 回続けて）')}),
        item(6, 'failed', at(18, 11), 'Widget Pro を公開できなかった', change: '通知を足す', more: {'failure': failure(3988, relation: '18:25 にも同じ失敗（2 回続けて）')}),
        item(4, 'done', at(18, 0), 'Widget Pro を公開した', change: '答えを直す'),
        item(2, 'failed', at(17, 17), 'Widget Pro を公開できなかった', change: '後の記録を流す', more: {
          'failure': failure(3959, detail: '公開前の試験「1 件が終わらなくても、後の記録が流れる」が不合格'),
          'resolved': {'at': at(17, 28), 'text': '17:28 の公開で解消'},
        }),
        item(1, 'done', at(21, 40, daysAgo: 1), 'Notes を TestFlight へ送った', repo: 'acme/notes', app: 'Notes', kind: 'testflight', change: '並べ替えを足す'),
      ],
    };

Map<String, dynamic> stage(String key, String state, {int? when, String? reason, int? run, Map<String, dynamic> more = const {}}) =>
    {'key': key, 'state': state, if (state == 'running') 'started_at': when else 'at': ?when, 'reason': ?reason, if (run != null) 'run_id': 'r$run', ...more};

Map<String, dynamic> caseItem(int id, String title, int when, List<Map<String, dynamic>> stages, {String repo = appRepo, String app = 'Widget Pro', String state = 'merged', bool finished = false}) => {
      'id': id, 'repo': repo, 'app': app, 'branch': 'feat/$id', 'pr_number': id, 'title': title, 'state': state, 'draft': false,
      'created_at': when - 3600000, 'updated_at': when, 'finished': finished, 'archived': false, 'stages': stages,
    };

List<Map<String, dynamic>> merged(int when) => [stage('push', 'done', when: when - 1200000), stage('pr', 'done', when: when - 600000), stage('merge', 'done', when: when - 60000)];

const failedOnce = '$failedTest（4000 件中 1 件）';

/// カードの場面：実行中・失敗・マージの衝突・待ち・解消して終わった物
Map<String, dynamic> cases() => {
      'ok': true,
      'open_attention': 2,
      'cases': [
        caseItem(24, '答えを直す', at(18, 0), [...merged(at(17, 58)), stage('deploy', 'done', when: at(18, 0), run: 4, reason: '17:17 に失敗し、18:00 の公開で解消しました', more: {'related_run_ids': ['r2']}), stage('testflight', 'na')], finished: true),
        caseItem(27, '見出しをそろえる', at(18, 28), [...merged(at(18, 20)), stage('deploy', 'done', when: at(18, 22), run: 9), stage('testflight', 'running', when: at(18, 28), run: 13, more: {'queued': true})]),
        caseItem(28, '通知を足す', at(18, 25), [...merged(at(18, 24)), stage('deploy', 'failed', when: at(18, 25), run: 11, reason: failedOnce, more: {'related_run_ids': ['r6']}), stage('testflight', 'waiting')]),
        caseItem(30, '並べ替えを足す', at(18, 10), [stage('push', 'done', when: at(17, 0)), stage('pr', 'done', when: at(17, 5)), stage('merge', 'failed', when: at(18, 10), reason: 'main と衝突しています'), stage('deploy', 'waiting'), stage('testflight', 'waiting')], state: 'open'),
        caseItem(31, '検索を速くする', at(18, 27), [...merged(at(18, 26)), stage('deploy', 'running', when: at(18, 27), run: 12), stage('testflight', 'na')], repo: 'acme/notes', app: 'Notes'),
      ],
    };

Map<String, dynamic> progress() => {
      'ok': true,
      'run': {'run_id': 'r11', 'repo': appRepo, 'workflow': '.upbeater/deploy.yml', 'event': 'push', 'branch': 'main', 'status': 'completed', 'conclusion': 'failure'},
      'jobs': [
        {'job_id': 'j1', 'name': 'リレーを公開'},
      ],
      'progress': {
        'events': [
          {'at': at(18, 24), 'text': '「見出しをそろえる」をマージ'},
          {'at': at(18, 24), 'text': '準備'},
          {'at': at(18, 24), 'text': '試験を開始'},
          {'at': at(18, 25), 'text': '試験が不合格', 'failed': true},
          {'at': at(18, 25), 'text': '公開は行わずに終了'},
        ],
        'skipped': '「公開」など 11 の手順は行っていません',
      },
      'failure': failure(4000, relation: '18:11 にも同じ失敗（2 回続けて）'),
      'item': (scene()['done'] as List).first,
    };

/// 呼ばれた道具と引数を記録する模擬 Hub
ConsoleService sceneService(List<(String, Map<String, dynamic>)> calls, {Map<String, dynamic> Function(Map<String, dynamic> args)? timeline, Map<String, dynamic> Function()? cards, bool oldHub = false, Map<String, dynamic> Function(String name)? other}) {
  http.Response ok(Object? id, Object p) => http.Response.bytes(utf8.encode(jsonEncode({'jsonrpc': '2.0', 'id': id, 'result': p})), 200, headers: {'content-type': 'application/json; charset=utf-8'});
  final hub = MockClient((req) async {
    final body = jsonDecode(req.body) as Map<String, dynamic>;
    if (body['method'] == 'initialize') return ok(body['id'], {'protocolVersion': '2025-03-26'});
    final params = body['params'] as Map<String, dynamic>;
    final name = params['name'] as String;
    calls.add((name, (params['arguments'] as Map).cast<String, dynamic>()));
    if (oldHub && name == 'list_cases' && (params['arguments'] as Map).containsKey('tz_minutes')) {
      return http.Response.bytes(utf8.encode(jsonEncode({'jsonrpc': '2.0', 'id': body['id'], 'error': {'code': -32602, 'message': '引数.tz_minutes は使えない項目です'}})), 200, headers: {'content-type': 'application/json; charset=utf-8'});
    }
    final payload = switch (name) {
      'list_timeline' => timeline?.call((params['arguments'] as Map).cast<String, dynamic>()) ?? scene(),
      'list_cases' => cards?.call() ?? cases(),
      'get_run' => other?.call(name) ?? progress(),
      'get_logs' => {'ok': true, 'log': '1 行目\n2 行目', 'truncated': false},
      _ => other?.call(name) ?? {'ok': true, 'message': '先頭で送ります'},
    };
    return ok(body['id'], {'content': [{'type': 'text', 'text': jsonEncode(payload)}], 'structuredContent': payload});
  });
  final s = ConsoleService(secrets: MemorySecretStore(), clientFactory: (u, t) => McpClient(hubUrl: u, token: t, httpClient: hub));
  s.token = 'upb_m_test';
  return s;
}
