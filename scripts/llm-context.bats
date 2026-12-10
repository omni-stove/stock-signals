#!/usr/bin/env bats
# scripts/llm-context.bats
# llm-context.sh が /judge-context の JSON から LLM が読まないフィールドだけを除く挙動を検証する。
#
# 実行: pnpm run test:sh
#
# @test の説明は ASCII のみ (bats 1.13 は非ASCIIのテスト名を実行できない)。

setup() {
  ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  SCRIPT="$ROOT/scripts/llm-context.sh"
  IN="$BATS_TEST_TMPDIR/in.json"
  OUT="$BATS_TEST_TMPDIR/out.json"
}

@test "args: missing output path fails with usage" {
  run bash "$SCRIPT" "$IN"
  [ "$status" -ne 0 ]
}

@test "drops excluded fields, keeps everything else" {
  cat > "$IN" <<'JSON'
{"code":"8035","market_phase":"session",
 "daily":{"status":"ok","rows_n":30,"close":100,
   "bollinger":{"state":"squeeze","upper":110},
   "volume_pace":{"bands":[{"from":"09:00"}],"excluded":[]}},
 "margin":{"status":"ok","rows_n":12,"jsf":{"ratio":1.2}},
 "premarket":{"status":"ok","age_hours":4,"us_close_jst_date":"2026-12-10","us_session":"fresh",
   "nikkei_futures_price":59515,"nikkei_contract":"12月限","us10y_yield":4.9,"us10y_date":"2026-12-09"},
 "prices":{"status":"ok","quote_status":"live","age_hours":0,
   "latest":{"slot":"2026-12-10T12:40","price":100,"quote_time":"2026-12-10T12:40+09:00"}},
 "trend":{"status":"ok","latest_date":"2026-12-09","close":100,"ma75":90},
 "relative":{"status":"ok","latest_date":"2026-12-09","returns":[]},
 "market_brief":{"date":"2026-12-10","body":"x"}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq 'has("volume_pace") or has("rows_n")' <<<"$(jq .daily "$OUT")")" = false ]
  [ "$(jq '.margin | has("rows_n")' "$OUT")" = false ]
  expected="$(jq -S 'del(.daily.volume_pace, .daily.rows_n, .margin.rows_n,
    .premarket.age_hours, .premarket.us_close_jst_date, .premarket.nikkei_futures_price,
    .premarket.nikkei_contract, .prices.age_hours, .prices.latest.slot,
    .trend.latest_date, .trend.close)' "$IN")"
  [ "$(jq -S . "$OUT")" = "$expected" ]
}

@test "short_interest: drops unlisted lending and zero-ratio holders" {
  cat > "$IN" <<'JSON'
{"short_interest":{
  "lending":{"status":"ok","listed":false,"fee":null,"fee_streak_days":0},
  "positions":{"status":"ok","holders_n":2,"total_ratio_pct":0.9,
    "holders":[{"holder":"A","ratio_pct":0.9,"calc_date":"2026-12-07"},
               {"holder":"B","ratio_pct":0,"calc_date":"2025-11-26"}]}}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq -c .short_interest "$OUT")" = '{"positions":{"status":"ok","holders_n":1,"total_ratio_pct":0.9,"holders":[{"holder":"A","ratio_pct":0.9,"calc_date":"2026-12-07"}]}}' ]
}

@test "short_interest: holders_n counts only holders with a position when zero rows are cut" {
  cat > "$IN" <<'JSON'
{"short_interest":{"positions":{"status":"ok","holders_n":7,
  "holders":[{"holder":"A","ratio_pct":0.9},{"holder":"B","ratio_pct":0.8},
             {"holder":"C","ratio_pct":0.7},{"holder":"D","ratio_pct":0.6},
             {"holder":"E","ratio_pct":0}]}}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq '.short_interest.positions.holders_n' "$OUT")" = 4 ]
  [ "$(jq '.short_interest.positions.holders | length' "$OUT")" = 4 ]
}

@test "short_interest: holders_n is kept when no zero rows are cut" {
  cat > "$IN" <<'JSON'
{"short_interest":{"positions":{"status":"ok","holders_n":8,
  "holders":[{"holder":"A","ratio_pct":0.9},{"holder":"B","ratio_pct":0.8}]}}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq '.short_interest.positions.holders_n' "$OUT")" = 8 ]
}

@test "short_interest: keeps listed lending, drops the block when nothing is left" {
  cat > "$IN" <<'JSON'
{"short_interest":{"lending":{"status":"ok","listed":true,"fee":0.05,"fee_streak_days":2}}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq -S . "$OUT")" = "$(jq -S . "$IN")" ]
  printf '%s' '{"code":"1","short_interest":{"lending":{"status":"ok","listed":false}}}' > "$IN"
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq -c . "$OUT")" = '{"code":"1"}' ]
}

@test "output is a single line" {
  printf '%s' '{"a":{"b":1},"c":[1,2]}' > "$IN"
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(wc -l < "$OUT" | tr -d ' ')" = 1 ]
}

@test "absent or non-ok blocks pass through unchanged" {
  cat > "$IN" <<'JSON'
{"code":"8035","daily":null,"prices":{"status":"ok"}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq -S . "$OUT")" = "$(jq -S . "$IN")" ]
}

@test "invalid JSON fails and writes no output" {
  printf '{"daily":' > "$IN"
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -ne 0 ]
  [ ! -e "$OUT" ]
}
