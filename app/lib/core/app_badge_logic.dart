/// リポジトリのバッジ（AppBadge）の見た目を決める純粋関数群。
/// 同じ repo は常に同じ色・同じモノグラムになる（決定的）。テスト対象はここ
library;

/// `owner/name` から表示用の短い名前を取り出す
String repoShortName(String repo) {
  final trimmed = repo.trim();
  final i = trimmed.lastIndexOf('/');
  if (i < 0 || i == trimmed.length - 1) return trimmed;
  return trimmed.substring(i + 1);
}

/// モノグラム。区切り記号を除いた先頭の文字で作る。空白の代わりに必ず何か出す
/// - 英数字：先頭2文字（1文字目だけ大文字）。例：Upbeater → Up、PLEATS-web → PL
/// - 日本語など英数字以外の文字：先頭の1文字（幅が広いので1文字）。例：交通費GAS → 交
/// - 文字が1つも無い（空・記号だけ）：「・」
String repoMonogram(String repo) {
  final letters = repoShortName(repo).replaceAll(RegExp(r'[^\p{L}\p{N}]', unicode: true), '');
  if (letters.isEmpty) return '・';
  final chars = letters.runes.map(String.fromCharCode).toList();
  final first = chars.first;
  if (!RegExp(r'^[A-Za-z0-9]$').hasMatch(first)) return first;
  if (chars.length == 1 || !RegExp(r'^[A-Za-z0-9]$').hasMatch(chars[1])) return first.toUpperCase();
  return first.toUpperCase() + chars[1];
}

/// 名前のハッシュから色相（0〜360）を決める。名前が違えば色が十分に散るよう、
/// 文字列全体に位置の重みを掛けた単純なハッシュを使う
double repoHue(String repo) {
  var hash = 0;
  final s = repo.trim().toLowerCase();
  for (var i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.codeUnitAt(i)) & 0x7fffffff;
  }
  return (hash % 360).toDouble();
}
