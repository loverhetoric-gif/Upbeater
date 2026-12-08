/**
 * Durable Object と同じ形の部品（Mac のローカルの Hub 用）
 * - 名前ごとに 1 つの実体を同じプロセスの中に作る（RepoCoordinator は自分で処理を直列にしている）
 * - 永続領域（ctx.storage の get・put・delete・getAlarm・setAlarm）は SQLite の表に置く。プロセスが落ちても残る
 * - アラームはタイマーで鳴らす。起動し直した時は start() が、残っているアラームを鳴らし直す（過ぎていればすぐ）
 */
import type { LocalD1Database } from "./d1";

/** cloudflare:workers の DurableObject の代わり（ctx と env を持つだけ） */
export class DurableObject<E = unknown> {
  constructor(
    protected readonly ctx: LocalDurableState,
    protected readonly env: E,
  ) {}
}

interface Alarmable {
  fetch(req: Request): Promise<Response>;
  alarm?(): Promise<void>;
}

const TABLES = `
CREATE TABLE IF NOT EXISTS local_do_storage (ns TEXT NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (ns, name, key));
CREATE TABLE IF NOT EXISTS local_do_alarms (ns TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (ns, name));
`;

export class LocalDurableStorage {
  constructor(
    private readonly db: LocalD1Database,
    private readonly ns: string,
    private readonly name: string,
    private readonly onAlarm: (at: number | null) => void,
  ) {}

  async get<T>(key: string): Promise<T | undefined> {
    const r = this.db.sqlite.prepare("SELECT value FROM local_do_storage WHERE ns = ? AND name = ? AND key = ?").get(this.ns, this.name, key) as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as T) : undefined;
  }

  async put<T>(key: string, value: T): Promise<void> {
    this.db.sqlite
      .prepare("INSERT INTO local_do_storage (ns, name, key, value) VALUES (?, ?, ?, ?) ON CONFLICT (ns, name, key) DO UPDATE SET value = excluded.value")
      .run(this.ns, this.name, key, JSON.stringify(value));
  }

  async delete(key: string): Promise<boolean> {
    return Number(this.db.sqlite.prepare("DELETE FROM local_do_storage WHERE ns = ? AND name = ? AND key = ?").run(this.ns, this.name, key).changes) > 0;
  }

  async getAlarm(): Promise<number | null> {
    const r = this.db.sqlite.prepare("SELECT at FROM local_do_alarms WHERE ns = ? AND name = ?").get(this.ns, this.name) as { at: number } | undefined;
    return r ? Number(r.at) : null;
  }

  async setAlarm(at: number | Date): Promise<void> {
    const t = typeof at === "number" ? at : at.getTime();
    this.db.sqlite.prepare("INSERT INTO local_do_alarms (ns, name, at) VALUES (?, ?, ?) ON CONFLICT (ns, name) DO UPDATE SET at = excluded.at").run(this.ns, this.name, t);
    this.onAlarm(t);
  }

  async deleteAlarm(): Promise<void> {
    this.db.sqlite.prepare("DELETE FROM local_do_alarms WHERE ns = ? AND name = ?").run(this.ns, this.name);
    this.onAlarm(null);
  }
}

export interface LocalDurableState {
  id: { name: string; toString(): string };
  storage: LocalDurableStorage;
}

export interface LocalDurableStub {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
  readonly name: string;
}

/** 失敗したアラームのやり直し（Workers と同じ：2 秒から倍々、最大 6 回） */
export const ALARM_RETRY_BASE_MS = 2_000;
export const ALARM_MAX_RETRIES = 6;

type Ctor<E> = new (ctx: LocalDurableState, env: E) => Alarmable;

export class LocalDurableNamespace<E> {
  private readonly instances = new Map<string, { obj: Alarmable; state: LocalDurableState; timer?: ReturnType<typeof setTimeout> }>();
  private stopped = false;
  private readonly retries = new Map<string, number>();

  constructor(
    private readonly db: LocalD1Database,
    private readonly ns: string,
    private readonly ctor: Ctor<E>,
    private readonly env: () => E,
    /** 試験ではタイマーで鳴らさず、runDurableObjectAlarm で鳴らす */
    private readonly autoAlarms = true,
    /** 失敗したアラームのやり直しの最初の間隔（試験で短くする） */
    private readonly retryBaseMs = ALARM_RETRY_BASE_MS,
  ) {
    db.sqlite.exec(TABLES);
  }

  idFromName(name: string): { name: string; toString(): string } {
    return { name, toString: () => name };
  }

  private instance(name: string) {
    let it = this.instances.get(name);
    if (!it) {
      const state: LocalDurableState = {
        id: this.idFromName(name),
        storage: new LocalDurableStorage(this.db, this.ns, name, (at) => this.schedule(name, at)),
      };
      it = { obj: new this.ctor(state, this.env()), state };
      this.instances.set(name, it);
    }
    return it;
  }

  get(id: { name: string }): LocalDurableStub {
    const name = id.name;
    return {
      name,
      fetch: (input, init) => this.instance(name).obj.fetch(input instanceof Request ? input : new Request(input, init)),
    };
  }

  /** 実体と永続領域を取り出す（試験の runInDurableObject 用） */
  peek(name: string): { obj: Alarmable; state: LocalDurableState } {
    const it = this.instance(name);
    return { obj: it.obj, state: it.state };
  }

  /** アラームを今すぐ鳴らす（予定が無ければ false） */
  async runAlarm(name: string): Promise<boolean> {
    const it = this.instance(name);
    const at = await it.state.storage.getAlarm();
    if (at === null) return false;
    this.db.sqlite.prepare("DELETE FROM local_do_alarms WHERE ns = ? AND name = ?").run(this.ns, name);
    if (it.timer) clearTimeout(it.timer);
    await it.obj.alarm?.();
    return true;
  }

  private schedule(name: string, at: number | null): void {
    const it = this.instances.get(name);
    if (it?.timer) clearTimeout(it.timer);
    if (!it || at === null || !this.autoAlarms || this.stopped) return;
    // setTimeout の上限（約 24.8 日）を超える時は、上限で起きて予定を見直す
    const delay = Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1);
    it.timer = setTimeout(() => {
      void (async () => {
        const now = await it.state.storage.getAlarm();
        if (now === null) return;
        if (now > Date.now()) return this.schedule(name, now);
        try {
          await this.runAlarm(name);
          this.retries.delete(name);
        } catch (e) {
          // Workers と同じく、失敗したアラームは 2 秒から間隔を倍にして最大 6 回までやり直す
          const n = (this.retries.get(name) ?? 0) + 1;
          console.error(`アラームの処理に失敗しました（${this.ns}/${name}・${n} 回目）`, e instanceof Error ? e.name : typeof e);
          if (n > ALARM_MAX_RETRIES) return void this.retries.delete(name);
          this.retries.set(name, n);
          await it.state.storage.setAlarm(Date.now() + this.retryBaseMs * 2 ** (n - 1));
        }
      })();
    }, delay);
    (it.timer as { unref?: () => void }).unref?.();
  }

  /** 起動時：残っているアラームを鳴らし直す（過ぎていればすぐ） */
  start(): void {
    const rows = this.db.sqlite.prepare("SELECT name, at FROM local_do_alarms WHERE ns = ?").all(this.ns) as { name: string; at: number }[];
    for (const r of rows) {
      this.instance(r.name);
      this.schedule(r.name, Number(r.at));
    }
  }

  stop(): void {
    this.stopped = true;
    for (const it of this.instances.values()) if (it.timer) clearTimeout(it.timer);
  }
}
