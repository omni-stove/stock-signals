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
# daily.volume_pace は post-brief.sh の板目安だけが使う。日経先物の値段は比べる基準が無く読めない。
# 鮮度の時刻は status・quote_status・us_session に判定済みで、trend の日付と終値は daily と同じ。
# relative.latest_date は TOPIX の遅れで daily より古くなり、premarket.us10y_date は債券市場の休場や
# CSV の公開遅れで us_session が fresh のまま古くなるので、どちらも残す。
# 逆日歩の一覧に載らない銘柄の lending は値が全部 null で、比率 0 の保有者は残高が無い。holders_n は
# 上位 5 件を超える保有者も数えるので残す。holders は比率の降順で上位 5 件なので、そこに比率 0 の行が
# あれば 6 件目以降もすべて比率 0 で、残高を持つ保有者は絞った holders で全部になる。
EXCLUDE='del(
  .daily.volume_pace,
  .daily.rows_n,
  .margin.rows_n,
  .premarket.nikkei_futures_price,
  .premarket.nikkei_contract,
  .premarket.age_hours,
  .premarket.us_close_jst_date,
  .prices.age_hours,
  .prices.latest.slot,
  .trend.close,
  .trend.latest_date
)
| if .short_interest.lending.listed == false then del(.short_interest.lending) else . end
| if .short_interest.positions.holders != null
  then .short_interest.positions |= (
    ([.holders[] | select(.ratio_pct == 0)] | length) as $zero
    | .holders |= map(select(.ratio_pct != 0))
    | if $zero > 0 and .holders_n != null then .holders_n = (.holders | length) else . end
  ) else . end
| if .short_interest == {} then del(.short_interest) else . end'

# 失敗時に途中まで書いた出力を LLM に渡さないよう、一時ファイルを経てから置き換える。
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
# LLM には読みやすさより入力の量が効くので、整形せず 1 行で書く。
jq -c "$EXCLUDE" "$IN" > "$tmp"
mv "$tmp" "$OUT"
