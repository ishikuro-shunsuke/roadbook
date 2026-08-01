#!/usr/bin/env bash
# Dev Container 起動後: 依存インストールとツール確認。
# 失敗してもコンテナは使える。
set -u

ok() { printf '  OK  %s\n' "$*"; }
ng() { printf '  !!  %s\n' "$*"; }

echo "==> post-create checks"

command -v node >/dev/null 2>&1 && ok "node $(node -p 'process.versions.node')" || ng "node missing"
command -v npm >/dev/null 2>&1 && ok "npm $(npm -v)" || ng "npm missing"

for c in git gh claude; do
  command -v "$c" >/dev/null 2>&1 && ok "$c" || ng "$c missing"
done

if gh auth status >/dev/null 2>&1; then
  ok "gh authenticated (~/.config/gh をホストと共有)"
else
  ng "gh 未ログイン — HTTPS remote に push できない。ホスト側の gh auth status を確認"
fi

echo "==> npm install (worker / widget)"
(cd worker && npm install) && ok "worker deps" || ng "worker npm install failed"
(cd widget && npm install) && ok "widget deps" || ng "widget npm install failed"

if (cd worker && npx wrangler --version >/dev/null 2>&1); then
  ok "wrangler $(cd worker && npx wrangler --version 2>/dev/null | head -1) (worker の local dep)"
else
  ng "wrangler missing — worker/npm install を確認"
fi

if (cd worker && npx wrangler whoami >/dev/null 2>&1); then
  ok "wrangler authenticated (~/.config/.wrangler をホストと共有)"
else
  ng "wrangler 未ログイン — コンテナ内で: cd worker && npx wrangler login --callback-host 0.0.0.0"
fi

echo "==> done"
echo "  worker: cd worker && npm run dev"
echo "  widget: cd widget && npm run build"
echo "  login:  cd worker && npx wrangler login --callback-host 0.0.0.0"
