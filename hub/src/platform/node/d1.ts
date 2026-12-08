/**
 * D1 と同じ形の部品（Mac のローカルの Hub 用。docs/DESIGN.md「Hub を Mac のローカルで動かす」）
 * - Node.js の標準機能 node:sqlite の上に、Hub のコードが使う D1 の形（prepare・bind・first・all・run・raw・batch・exec）だけを置く
 * - batch は 1 つのトランザクションで実行する（途中で失敗したら全部戻す。D1 と同じ）
 * - 結果の meta は changes・last_row_id を返す（Hub のコードが読むのは changes だけ）
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

type Row = Record<string, unknown>;

export interface LocalD1Meta {
  changes: number;
  last_row_id: number;
  duration: number;
  rows_read: number;
  rows_written: number;
  changed_db: boolean;
  size_after: number;
}

export interface LocalD1Result<T = Row> {
  results: T[];
  success: true;
  meta: LocalD1Meta;
}

/** D1 が受け付ける値だけを SQLite に渡す（D1 と同じく undefined は誤り、真偽値は 1・0 に直す） */
function toSql(v: unknown, i: number): SQLInputValue {
  if (v === undefined) throw new TypeError(`D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'（${i + 1} 番目の値）`);
  if (v === null || typeof v === "number" || typeof v === "string" || typeof v === "bigint") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  throw new TypeError(`D1_TYPE_ERROR: Type '${typeof v}' not supported（${i + 1} 番目の値）`);
}

/** SQLite の BLOB は D1 と同じく数の配列で返す */
function fromSql(row: Row): Row {
  for (const k of Object.keys(row)) {
    const v = row[k];
    if (v instanceof Uint8Array) row[k] = Array.from(v);
  }
  return row;
}

const meta = (changes = 0, lastRowId = 0, started = performance.now()): LocalD1Meta => ({
  changes,
  last_row_id: lastRowId,
  duration: performance.now() - started,
  rows_read: 0,
  rows_written: changes,
  changed_db: changes > 0,
  size_after: 0,
});

/**
 * 番号付きの値（?1・?2…。同じ番号を何度も使える）を、番号なしの ? と並べ直した値に直す。
 * node:sqlite は番号付きの値を受け付けないため（D1 は受け付ける）。文字列・識別子・コメントの中は触らない
 */
const numberedCache = new Map<string, { sql: string; order: number[] } | null>();
export function expandNumbered(sql: string): { sql: string; order: number[] } | null {
  const hit = numberedCache.get(sql);
  if (hit !== undefined) return hit;
  let out = "";
  const order: number[] = [];
  let i = 0;
  let found = false;
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "'" || c === '"' || c === "`") {
      const end = sql.indexOf(c, i + 1);
      const j = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, j);
      i = j;
    } else if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const j = end < 0 ? sql.length : end;
      out += sql.slice(i, j);
      i = j;
    } else if (c === "?" && /[0-9]/.test(sql[i + 1] ?? "")) {
      let j = i + 1;
      while (/[0-9]/.test(sql[j] ?? "")) j++;
      order.push(Number(sql.slice(i + 1, j)));
      out += "?";
      found = true;
      i = j;
    } else if (c === "?") {
      order.push(order.length + 1);
      out += "?";
      i++;
    } else {
      out += c;
      i++;
    }
  }
  const r = found ? { sql: out, order } : null;
  numberedCache.set(sql, r);
  return r;
}

export class LocalD1Statement {
  readonly sql: string;
  private readonly order: number[] | null;

  constructor(
    private readonly db: LocalD1Database,
    sql: string,
    private readonly values: unknown[] = [],
  ) {
    const x = expandNumbered(sql);
    this.sql = x ? x.sql : sql;
    this.order = x ? x.order : null;
  }

  bind(...values: unknown[]): LocalD1Statement {
    const s = Object.create(LocalD1Statement.prototype) as LocalD1Statement;
    Object.assign(s, { db: this.db, sql: this.sql, order: this.order, values });
    return s;
  }

  private params(): SQLInputValue[] {
    const v = this.values.map(toSql);
    return this.order ? this.order.map((n) => (n >= 1 && n <= v.length ? v[n - 1]! : null)) : v;
  }

  /** 1 行目（列名を渡せばその値）。無ければ null */
  async first<T = Row>(column?: string): Promise<T | null> {
    return this.firstSync<T>(column);
  }

  firstSync<T = Row>(column?: string): T | null {
    const row = this.db.sqlite.prepare(this.sql).get(...this.params()) as Row | undefined;
    if (!row) return null;
    if (column === undefined) return fromSql(row) as T;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return fromSql(row)[column] as T;
  }

  async all<T = Row>(): Promise<LocalD1Result<T>> {
    return this.allSync<T>();
  }

  allSync<T = Row>(): LocalD1Result<T> {
    const started = performance.now();
    const st = this.db.sqlite.prepare(this.sql);
    const results = (st.all(...this.params()) as Row[]).map(fromSql) as T[];
    return { results, success: true, meta: meta(0, 0, started) };
  }

  async run<T = Row>(): Promise<LocalD1Result<T>> {
    return this.runSync<T>();
  }

  runSync<T = Row>(): LocalD1Result<T> {
    const started = performance.now();
    const st = this.db.sqlite.prepare(this.sql);
    // RETURNING の付いた文は行を返す。D1 の run も results に入れて返す
    if (/\breturning\b/i.test(this.sql)) {
      const before = this.db.sqlite.prepare("SELECT total_changes() AS n").get() as { n: number };
      const results = (st.all(...this.params()) as Row[]).map(fromSql) as T[];
      const after = this.db.sqlite.prepare("SELECT total_changes() AS n").get() as { n: number };
      const last = this.db.sqlite.prepare("SELECT last_insert_rowid() AS id").get() as { id: number };
      return { results, success: true, meta: meta(Number(after.n) - Number(before.n), Number(last.id), started) };
    }
    const r = st.run(...this.params());
    return { results: [], success: true, meta: meta(Number(r.changes), Number(r.lastInsertRowid), started) };
  }

  async raw<T = unknown[]>(opts?: { columnNames?: boolean }): Promise<T[]> {
    const rows = (this.db.sqlite.prepare(this.sql).all(...this.params()) as Row[]).map(fromSql);
    const out = rows.map((r) => Object.values(r)) as T[];
    if (opts?.columnNames) {
      const names = rows[0] ? Object.keys(rows[0]) : [];
      return [names as T, ...out];
    }
    return out;
  }
}

export class LocalD1Database {
  readonly sqlite: DatabaseSync;

  constructor(path: string) {
    this.sqlite = new DatabaseSync(path);
    // WAL：読みと書きを同時にでき、落ちても壊れにくい。外部キーは D1 と同じく有効にする
    if (path !== ":memory:") this.sqlite.exec("PRAGMA journal_mode = WAL");
    this.sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
  }

  prepare(sql: string): LocalD1Statement {
    return new LocalD1Statement(this, sql);
  }

  /** すべて 1 つのトランザクションで実行し、どれかが失敗したら全部戻す */
  async batch<T = Row>(statements: LocalD1Statement[]): Promise<LocalD1Result<T>[]> {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const out = statements.map((s) => (/^\s*(select|with|pragma)\b/i.test(s.sql) && !/\breturning\b/i.test(s.sql) ? s.allSync<T>() : s.runSync<T>()));
      this.sqlite.exec("COMMIT");
      return out;
    } catch (e) {
      this.sqlite.exec("ROLLBACK");
      throw e;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const started = performance.now();
    this.sqlite.exec(sql);
    return { count: sql.split(";").filter((s) => s.trim()).length, duration: performance.now() - started };
  }

  close(): void {
    this.sqlite.close();
  }
}

/** migrations のフォルダの SQL を、まだ当てていないものだけ名前の順に当てる（当てた記録は d1_migrations。wrangler と同じ表の名前） */
export function applyMigrationFiles(db: LocalD1Database, files: { name: string; sql: string }[]): string[] {
  db.sqlite.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  const done = new Set((db.sqlite.prepare("SELECT name FROM d1_migrations").all() as { name: string }[]).map((r) => r.name));
  const applied: string[] = [];
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    if (done.has(f.name)) continue;
    db.sqlite.exec("BEGIN IMMEDIATE");
    try {
      db.sqlite.exec(f.sql);
      db.sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f.name);
      db.sqlite.exec("COMMIT");
    } catch (e) {
      db.sqlite.exec("ROLLBACK");
      throw new Error(`migration ${f.name} を当てられません：${e instanceof Error ? e.message : String(e)}`);
    }
    applied.push(f.name);
  }
  return applied;
}
