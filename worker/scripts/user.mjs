#!/usr/bin/env node
/**
 * ユーザー登録簿 (USERS KV) の管理ツール。
 *
 *   npm run user:add -- --label shunsuke --notion-key ntn_xxx [--db <database id>]...
 *   npm run user:list
 *   npm run user:remove -- --api-key <Roadbook API キー>
 *
 * API キーはこのスクリプトが生成し、標準出力に一度だけ表示する。
 * KV に入るのは sha256 ハッシュなので、表示された値を控え損ねたら再発行するしかない。
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

const KV_BINDING = "USERS";
/** worker/src/users.ts の API_KEY_PREFIX と揃えること */
const API_KEY_PREFIX = "rbk_";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** --foo bar / --foo=bar の両方を受ける。同じキーが複数回来たら配列に積む */
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;

    const eq = token.indexOf("=");
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
    let value;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith("--")) {
      value = argv[++i];
    } else {
      value = true;
    }

    if (key in out) out[key] = [].concat(out[key], value);
    else out[key] = value;
  }
  return out;
}

function wrangler(args) {
  return execFileSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const REMOTE = ["--binding", KV_BINDING, "--remote"];

function add(args) {
  const notionKey = args["notion-key"];
  if (typeof notionKey !== "string" || !notionKey.startsWith("ntn_")) {
    fail("--notion-key に Notion のインテグレーショントークン (ntn_ で始まる) を渡してください");
  }

  const label = typeof args.label === "string" ? args.label : undefined;
  const allowed = args.db ? [].concat(args.db).map((id) => String(id).replace(/-/g, "")) : [];

  // 32 バイトを base64url に。記号が少なくコピペ事故が起きにくい
  const apiKey = API_KEY_PREFIX + randomBytes(32).toString("base64url");

  const record = {
    notionApiKey: notionKey,
    ...(label ? { label } : {}),
    keyHint: `${apiKey.slice(0, API_KEY_PREFIX.length + 4)}…`,
    ...(allowed.length > 0 ? { allowedDatabaseIds: allowed } : {}),
    createdAt: new Date().toISOString(),
  };

  wrangler(["kv", "key", "put", sha256(apiKey), JSON.stringify(record), ...REMOTE]);

  console.log("");
  console.log(`登録しました${label ? `: ${label}` : ""}`);
  console.log(`  許可 DB : ${allowed.length > 0 ? allowed.join(", ") : "制限なし"}`);
  console.log("");
  console.log("  Roadbook API キー (この一度しか表示されません):");
  console.log("");
  console.log(`    ${apiKey}`);
  console.log("");
  console.log("  FigJam の「設定」→「Roadbook API キー」に貼り付けてください。");
  console.log("");
}

function list() {
  const raw = wrangler(["kv", "key", "list", ...REMOTE]);
  const keys = JSON.parse(raw);

  if (keys.length === 0) {
    console.log("登録されているユーザーはいません");
    return;
  }

  console.log(`${keys.length} 人が登録されています:`);
  for (const { name } of keys) {
    const value = JSON.parse(wrangler(["kv", "key", "get", name, ...REMOTE]));
    const allowed = value.allowedDatabaseIds?.join(", ") ?? "制限なし";
    console.log(`  - ${value.label ?? "(ラベルなし)"}  ${value.keyHint ?? "?"}`);
    console.log(`      DB: ${allowed}   登録: ${value.createdAt ?? "?"}`);
    console.log(`      key hash: ${name}`);
  }
}

function remove(args) {
  // ハッシュしか KV に無いので、消すには API キー本体かそのハッシュが要る
  const apiKey = args["api-key"];
  const hash = typeof args.hash === "string" ? args.hash : typeof apiKey === "string" ? sha256(apiKey) : null;
  if (!hash) fail("--api-key <API キー> または --hash <key hash> を指定してください");

  wrangler(["kv", "key", "delete", hash, ...REMOTE]);
  console.log(`削除しました (${hash})`);
}

function fail(message) {
  console.error(`エラー: ${message}`);
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);

switch (command) {
  case "add":
    add(args);
    break;
  case "list":
    list();
    break;
  case "remove":
    remove(args);
    break;
  default:
    console.error("使い方: node scripts/user.mjs <add|list|remove> [options]");
    process.exit(1);
}
