#!/usr/bin/env node
/**
 * Mac のローカルの Hub と Cloudflare Tunnel を launchd で常駐させ、Hub を入れ替える（docs/DESIGN.md「Hub を Mac のローカルで動かす」「Hub の更新」）
 *
 *   node hub/scripts/local-service.mjs install [--dist <組み立てた Hub>] [--port 8790]
 *       組み立てた Hub（npm run build:node の dist/node）を版として置き、launchd で起動する。
 *       決めた時間の内に /healthz に答えなければ、直前の版に戻して起動し直し、失敗で終わる（直前の版が無ければ止める）
 *   node hub/scripts/local-service.mjs tunnel
 *       cloudflared を launchd で常駐させる。トークンはキーチェーン（サービス upbeater-hub・名前 TUNNEL_TOKEN）から起動の時に読み、ファイルに書かない
 *   node hub/scripts/local-service.mjs status | rollback | uninstall
 *   --redeliver on|off：起動時に届かなかった Webhook の再配達を頼むか（切り替えの後に on。設定は hub-app/settings.json に残り、自己更新でも引き継ぐ）
 *
 * 置き場所：~/Library/Application Support/Upbeater/hub-app/versions/<版>、current・previous はその版への別名（直前の版を 2 つまで残す）
 * データ（SQLite・blobs）は ~/Library/Application Support/Upbeater/hub で、版とは別（入れ替えで消さない）
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HUB = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HUB_LABEL = "com.upbeater.hub";
export const TUNNEL_LABEL = "com.upbeater.tunnel";
/** 入れ替えた後、新しい版が /healthz に答えるまでの待ち（設計書の数値の案：30 秒） */
export const HEALTH_TIMEOUT_MS = 30_000;
/** 残す版の数（今の版と直前の版。設計書「直前のバージョンを残す（2 つ）」） */
export const KEEP_VERSIONS = 2;

export function paths(home = homedir()) {
  const support = join(home, "Library", "Application Support", "Upbeater");
  const app = join(support, "hub-app");
  return {
    app,
    versions: join(app, "versions"),
    current: join(app, "current"),
    settings: join(app, "settings.json"),
    previous: join(app, "previous"),
    data: join(support, "hub"),
    logs: join(support, "hub-logs"),
    agents: join(home, "Library", "LaunchAgents"),
  };
}

const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** launchd の設定（plist）。秘密情報は入れない（Hub は起動時にキーチェーンから読む） */
export function plist({ label, program, env = {}, log }) {
  const envXml = Object.entries(env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key><string>${xmlEscape(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

/** 常駐の設定（切り替えの前後で変わる物だけ。秘密情報は置かない） */
export function readSettings(p) {
  try {
    return JSON.parse(readFileSync(p.settings, "utf8"));
  } catch {
    return {};
  }
}

export function hubPlist(p, { node = process.execPath, port = 8790, redeliver = false } = {}) {
  return plist({
    label: HUB_LABEL,
    program: [node, join(p.current, "bin", "hub-node.mjs")],
    env: {
      UPBEATER_HUB_MAIN: "1",
      UPBEATER_HUB_PORT: String(port),
      UPBEATER_HUB_DATA: p.data,
      UPBEATER_HUB_ASSETS: p.current,
      NODE_NO_WARNINGS: "1",
      ...(redeliver ? { UPBEATER_HUB_REDELIVER: "1" } : {}),
    },
    log: join(p.logs, "hub.log"),
  });
}

export function tunnelPlist(p, cloudflared = "/opt/homebrew/bin/cloudflared") {
  // トークンは起動のたびにキーチェーンから読み、環境変数で cloudflared に渡す（plist・ログに書かない）
  const script = `TUNNEL_TOKEN="$(/usr/bin/security find-generic-password -s upbeater-hub -a TUNNEL_TOKEN -w)" || exit 1; export TUNNEL_TOKEN; exec "${cloudflared}" tunnel --no-autoupdate run`;
  return plist({ label: TUNNEL_LABEL, program: ["/bin/sh", "-c", script], log: join(p.logs, "tunnel.log") });
}

const target = (link) => (existsSync(link) ? readlinkSync(link) : undefined);

function relink(link, to) {
  const tmp = `${link}.new`;
  rmSync(tmp, { force: true });
  symlinkSync(to, tmp);
  renameSync(tmp, link); // 名前の付け替えは一度に入れ替わる（途中の状態を残さない）
}

/** 版を置き、current を新しい版へ、previous を今までの版へ向ける。残す数を超えた古い版を消す */
export function stage(p, dist, version = `${Date.now()}`) {
  if (!existsSync(join(dist, "bin", "hub-node.mjs")) || !existsSync(join(dist, "migrations"))) throw new Error(`組み立てた Hub がありません：${dist}`);
  mkdirSync(p.versions, { recursive: true });
  const dir = join(p.versions, version);
  cpSync(dist, dir, { recursive: true });
  const before = target(p.current);
  if (before) relink(p.previous, before);
  relink(p.current, dir);
  const keep = new Set([dir, before].filter(Boolean).map((d) => basename(d)));
  const all = readdirSync(p.versions).sort();
  for (const v of all) if (!keep.has(v) && all.length > KEEP_VERSIONS) rmSync(join(p.versions, v), { recursive: true, force: true });
  return { dir, before };
}

/** current を previous の版に戻す（戻せなければ false） */
export function revert(p) {
  const prev = target(p.previous);
  if (!prev || !existsSync(prev)) return false;
  relink(p.current, prev);
  return true;
}

function launchctl(...args) {
  return execFileSync("/bin/launchctl", args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
}

function domain() {
  return `gui/${process.getuid()}`;
}

/** 常駐を読み直して起動する（無ければ登録） */
export function restart(label, plistPath) {
  try {
    launchctl("kickstart", "-k", `${domain()}/${label}`);
  } catch {
    launchctl("bootstrap", domain(), plistPath);
  }
}

export async function waitHealthy(port, timeoutMs = HEALTH_TIMEOUT_MS, fetchImpl = fetch) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetchImpl(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch {
      /* まだ起動していない */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function install(p, dist, port, redeliver) {
  mkdirSync(p.logs, { recursive: true });
  mkdirSync(p.agents, { recursive: true });
  mkdirSync(p.data, { recursive: true });
  const { dir, before } = stage(p, dist);
  const file = join(p.agents, `${HUB_LABEL}.plist`);
  const settings = readSettings(p);
  if (redeliver !== undefined) settings.redeliver = redeliver;
  mkdirSync(p.app, { recursive: true });
  writeFileSync(p.settings, JSON.stringify(settings));
  writeFileSync(file, hubPlist(p, { port, redeliver: settings.redeliver === true }));
  restart(HUB_LABEL, file);
  if (await waitHealthy(port)) {
    console.log(`Hub を入れ替えました（版 ${basename(dir)}）`);
    return 0;
  }
  if (before && revert(p)) {
    restart(HUB_LABEL, file);
    const ok = await waitHealthy(port);
    console.error(`新しい版が ${HEALTH_TIMEOUT_MS / 1000} 秒以内に答えないため、直前の版（${basename(before)}）に戻しました${ok ? "" : "（直前の版も答えません）"}`);
  } else {
    console.error("新しい版が答えません。直前の版が無いため戻せません");
  }
  return 1;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  let dist = join(HUB, "dist", "node");
  let port = 8790;
  let redeliver;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--dist") dist = resolve(rest[++i]);
    else if (rest[i] === "--port") port = Number(rest[++i]);
    else if (rest[i] === "--redeliver") redeliver = rest[++i] === "on";
  }
  const p = paths();
  switch (cmd) {
    case "install":
      process.exitCode = await install(p, dist, port, redeliver);
      return;
    case "rollback": {
      if (!revert(p)) {
        console.error("戻せる直前の版がありません");
        process.exitCode = 1;
        return;
      }
      restart(HUB_LABEL, join(p.agents, `${HUB_LABEL}.plist`));
      process.exitCode = (await waitHealthy(port)) ? 0 : 1;
      return;
    }
    case "tunnel": {
      mkdirSync(p.logs, { recursive: true });
      const file = join(p.agents, `${TUNNEL_LABEL}.plist`);
      writeFileSync(file, tunnelPlist(p));
      restart(TUNNEL_LABEL, file);
      console.log("Tunnel を常駐させました");
      return;
    }
    case "status":
      console.log(`今の版：${target(p.current) ?? "なし"}／直前の版：${target(p.previous) ?? "なし"}`);
      console.log(`/healthz：${(await waitHealthy(port, 3000)) ? "答えます" : "答えません"}`);
      return;
    case "uninstall":
      for (const label of [HUB_LABEL, TUNNEL_LABEL]) {
        try {
          launchctl("bootout", `${domain()}/${label}`);
        } catch {
          /* 登録されていない */
        }
        rmSync(join(p.agents, `${label}.plist`), { force: true });
      }
      console.log("常駐を外しました（データと版は残しています）");
      return;
    default:
      console.error("使い方：node hub/scripts/local-service.mjs install|tunnel|status|rollback|uninstall [--dist <dir>] [--port 8790]");
      process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
