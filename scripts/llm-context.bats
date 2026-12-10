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

@test "drops volume_pace and rows_n, keeps everything else" {
  cat > "$IN" <<'JSON'
{"code":"8035","market_phase":"session",
 "daily":{"status":"ok","rows_n":30,"close":100,
   "bollinger":{"state":"squeeze","upper":110},
   "volume_pace":{"bands":[{"from":"09:00"}],"excluded":[]}},
 "margin":{"status":"ok","rows_n":12,"jsf":{"ratio":1.2}},
 "market_brief":{"date":"2026-12-10","body":"x"}}
JSON
  run bash "$SCRIPT" "$IN" "$OUT"
  [ "$status" -eq 0 ]
  [ "$(jq 'has("volume_pace") or has("rows_n")' <<<"$(jq .daily "$OUT")")" = false ]
  [ "$(jq '.margin | has("rows_n")' "$OUT")" = false ]
  expected="$(jq -S 'del(.daily.volume_pace, .daily.rows_n, .margin.rows_n)' "$IN")"
  [ "$(jq -S . "$OUT")" = "$expected" ]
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
