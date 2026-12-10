#!/usr/bin/env bash
# scripts/llm-context.sh
# /judge-context の JSON から、どの LLM プロンプトも読まないフィールドを除いて書き出す。
# ワークフローは出力を LLM に @ で渡し、決定論の投稿スクリプトには入力 (全量) を渡す。
#
# 入力:
#   $1 = /judge-context の JSON ファイルのパス
#   $2 = 出力先のパス
# 出力: $2 に除外後の JSON。除外対象のブロックやキーが無い入力はそのまま通す。
#   JSON として読めない入力は非 0 で終え、$2 を書かない。

set -euo pipefail

IN="${1:?usage: llm-context.sh <in-json> <out-json>}"
OUT="${2:?usage: llm-context.sh <in-json> <out-json>}"

# 除外リスト。ticker-brief・crash-scenario・slack-reply のどれか 1 つでも読むフィールドは入れない。
# daily.volume_pace は post-brief.sh の板目安だけが使う。
EXCLUDE='del(
  .daily.volume_pace,
  .daily.rows_n,
  .margin.rows_n
)'

# 失敗時に途中まで書いた出力を LLM に渡さないよう、一時ファイルを経てから置き換える。
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
jq "$EXCLUDE" "$IN" > "$tmp"
mv "$tmp" "$OUT"
