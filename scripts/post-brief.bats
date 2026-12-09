#!/usr/bin/env bats
# scripts/post-brief.bats
# post-brief.sh が組み立てる Slack ペイロード (親 = 太字の headline + 方向感 + 決定論の数値行の context block、
# details = 材料/テクニカル/強気・弱気/注視点の section blocks + 観測行) と no_update の早期終了を検証する。
#
# 実行: pnpm run test:sh
#
# 設計:
#   - 外部呼び出し (curl) は POST_BRIEF_DRYRUN=1 で叩かず、組み立てた payload を
#     stderr に "POST <url> <json>" 形式で出すだけにする (注入口)。
#   - run は stderr も $output に混ぜる (2>&1) ので、stdout の状態行と stderr の
#     payload を同じ $output から jq / grep で突き合わせる。
#   - WORKER_URL は必須チェックがあるのでダミー値を渡す (dryrun なので curl は走らない)。
#   - @test の説明は ASCII のみ (bats 1.13 は非ASCIIのテスト名を実行できない)。

setup() {
  ROOT="$(cd "$(dirname "$BATS_TEST_FILENAME")/.." && pwd)"
  SCRIPT="$ROOT/scripts/post-brief.sh"
  # リバランス観測行は前段ステップが Worker /index-rebalance を並行取得して rebalance-file に
  # 書いたものを読む (post-brief.sh は curl しない)。bats では FETCH_REBALANCE_JSON で注入する
  # (rebalance-file 読みより優先)。既定は「窓外 (note 空)」とし、窓ありのテストだけ上書きする。
  export FETCH_REBALANCE_JSON="${FETCH_REBALANCE_JSON:-{\"ok\":true,\"note\":\"\"}}"
}

# 単純な brief-file (headline + 材料 1 件・分析 1 行) を書く。
write_brief() {
  jq -n --arg h "$1" --arg t "$2" --arg a "$3" \
    '{status:"brief",headline:$h,materials:[$t],bull:[$a],bear:[],watch:[]}'
}

# dryrun で post-brief.sh を実行 (brief-file のみ)。stderr も取り込む。
run_pb() {
  local ticker="$1" file="$2"
  run env \
    WORKER_URL="http://test.invalid" \
    SYNC_TOKEN="${SYNC_TOKEN:-}" \
    POST_BRIEF_DRYRUN=1 \
    FETCH_FORCED_JSON="${FETCH_FORCED_JSON:-}" \
    FETCH_REBALANCE_JSON="${FETCH_REBALANCE_JSON:-}" \
    bash "$SCRIPT" "$ticker" "$file" 2>&1
}

# stderr に出た "POST <url> <json>" 行のうち、url 末尾が $1 のものの JSON を返す。
payload_for() {
  printf '%s\n' "$output" | awk -v ep="$1" '
    $1=="POST" && $2 ~ ep"$" { $1=""; $2=""; sub(/^  /,""); print }'
}

# === 引数 / 前提チェック ====================================================

@test "args: missing ticker fails with usage" {
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 bash "$SCRIPT"
  [ "$status" -ne 0 ]
}

@test "args: missing brief-file fails" {
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 bash "$SCRIPT" 285A
  [ "$status" -ne 0 ]
}

@test "args: nonexistent brief-file fails" {
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 bash "$SCRIPT" 285A "$BATS_TEST_TMPDIR/nope.json"
  [ "$status" -ne 0 ]
}

@test "args: invalid JSON brief-file fails" {
  printf 'not json' > "$BATS_TEST_TMPDIR/bad.json"
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 bash "$SCRIPT" 285A "$BATS_TEST_TMPDIR/bad.json"
  [ "$status" -ne 0 ]
}

@test "args: missing WORKER_URL fails" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/m.json"
  run env POST_BRIEF_DRYRUN=1 bash "$SCRIPT" 285A "$BATS_TEST_TMPDIR/m.json"
  [ "$status" -ne 0 ]
}

# === no_update: 投稿も保存もしない正常出口 ===================================

@test "no_update: skips posting and exits 0" {
  jq -n '{status:"no_update",headline:null,materials:[],bull:[],bear:[],watch:[]}' \
    > "$BATS_TEST_TMPDIR/nu.json"
  run_pb 285A "$BATS_TEST_TMPDIR/nu.json"
  [ "$status" -eq 0 ]
  printf '%s\n' "$output" | grep -q "no update"
  # payload (POST 行) が一切出ていないこと
  [ -z "$(payload_for "/slack/post")" ]
}

@test "no_update: brief status with empty headline fails" {
  jq -n '{status:"brief",headline:null,materials:[],bull:[],bear:[],watch:[]}' \
    > "$BATS_TEST_TMPDIR/nh.json"
  run_pb 285A "$BATS_TEST_TMPDIR/nh.json"
  [ "$status" -ne 0 ]
}

# === payload 構造 ===========================================================

# kind / text / ticker / brief_body が載り、親の block は太字の headline だけ
@test "payload: carries kind, text, brief_body and bold headline as the only parent block" {
  write_brief "HEAD line" "2026-08-05 topic" "why it matters" > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.kind')" = "ticker-brief" ]
  [ "$(printf '%s' "$p" | jq -r '.ticker')" = "285A" ]
  [ "$(printf '%s' "$p" | jq -r '.text')" = "HEAD line" ]
  [ "$(printf '%s' "$p" | jq -r '.blocks | length')" -eq 1 ]
  [ "$(printf '%s' "$p" | jq -r '.blocks[0].text.text')" = "*HEAD line*" ]
  # スレッド詳細に本文が載る
  printf '%s' "$p" | jq -e '.details.text | test("why it matters")' >/dev/null
  # brief_body は LLM 由来の本文素テキスト (Worker が briefs に保存する)。
  printf '%s' "$p" | jq -e '.brief_body | test("2026-08-05 topic")' >/dev/null
  printf '%s' "$p" | jq -e '.brief_body | test("why it matters")' >/dev/null
  # 旧 signal フィールドは載らない。
  [ "$(printf '%s' "$p" | jq -r 'has("signal")')" = "false" ]
  printf '%s\n' "$output" | grep -q "slack skipped"
}

# emoji はセクション見出しに 1 回だけ出し、項目は ・ で並ぶ
@test "payload: emoji headings group items into one section each" {
  jq -n '{status:"brief",headline:"HEAD",
          materials:["2026-08-05 topic","2026-08-04 other"],
          technical:["tape read"],
          bull:["strong point","second point"],bear:["risk point"],watch:["next earnings"]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  # 新着 + テクニカル + 強気 + 弱気 + 注視 = 5 blocks
  [ "$(printf '%s' "$p" | jq -r '.details.blocks | length')" -eq 5 ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[0].text.text')" = "$(printf '🆕 *新着*\n・8/5 topic\n・8/4 other')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[1].text.text')" = "$(printf '📈 *テクニカル*\n・tape read')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[2].text.text')" = "$(printf '*強気*\n・strong point\n・second point')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[3].text.text')" = "$(printf '*弱気*\n・risk point')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[4].text.text')" = "$(printf '👀 *注視*\n・next earnings')" ]
  # テクニカルの読みは LLM 由来なので brief_body に含める
  printf '%s' "$p" | jq -e '.brief_body | test("tape read")' >/dev/null
}

# 項目が無いセクションは見出しごと出さない
@test "payload: empty groups produce no section" {
  jq -n '{status:"brief",headline:"HEAD",materials:[],technical:[],bull:[],bear:["risk point"],watch:[]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.details.blocks | length')" -eq 1 ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[0].text.text')" = "$(printf '*弱気*\n・risk point')" ]
}

# 全リストが空だと本文が組めないので落とす (headline だけの投稿は出さない)
@test "payload: brief with no content lines fails" {
  jq -n '{status:"brief",headline:"HEAD",materials:[],bull:[],bear:[],watch:[]}' \
    > "$BATS_TEST_TMPDIR/e.json"
  run_pb 285A "$BATS_TEST_TMPDIR/e.json"
  [ "$status" -ne 0 ]
}

# === lean: 方向感 (親の headline 直下に 1 行、brief_body の先頭にも載せる) ===

@test "lean: direction and basis render under the headline" {
  jq -n '{status:"brief",headline:"HEAD",lean:{direction:"bear",basis:"受注減速が先行"},
          materials:[],technical:[],bull:[],bear:["risk point"],watch:[]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks | length')" -eq 2 ]
  [ "$(printf '%s' "$p" | jq -r '.blocks[1].text.text')" = "🧭 *方向感*: 🐻 ↘ — 受注減速が先行" ]
  [ "$(printf '%s' "$p" | jq -r '.brief_body | split("\n")[0]')" = "🧭 *方向感*: 🐻 ↘ — 受注減速が先行" ]
}

@test "lean: bull renders with its emoji and up arrow" {
  jq -n '{status:"brief",headline:"HEAD",lean:{direction:"bull",basis:"受注が加速"},
          materials:[],technical:[],bull:["upside point"],bear:[],watch:[]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks[1].text.text')" = "🧭 *方向感*: 🐂 ↗ — 受注が加速" ]
}

@test "lean: null lean adds no block" {
  jq -n '{status:"brief",headline:"HEAD",lean:null,materials:[],technical:[],bull:[],bear:["risk point"],watch:[]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks | length')" -eq 1 ]
  printf '%s' "$p" | jq -e '.brief_body | test("方向感") | not' >/dev/null
}

@test "lean: a direction other than bull/bear adds no block" {
  jq -n '{status:"brief",headline:"HEAD",lean:{direction:"neutral",basis:"x"},materials:[],technical:[],bull:[],bear:["risk point"],watch:[]}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks | length')" -eq 1 ]
}

# === day: 当日の需給 (親の方向感の下に傾き 1 行、details に売り買いの出所と反転) ===

@test "day: direction and basis render under the lean, points and flip go to details" {
  jq -n '{status:"brief",headline:"HEAD",lean:{direction:"bull",basis:"受注が加速"},
          materials:[],technical:[],bull:["upside point"],bear:[],watch:[],
          day:{direction:"bear",basis:"信用買いの建値で戻り売り",points:["寄りは先物安で売り先行","上値は建値で重い"],flip:"建値を出来高で抜ける"}}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks[2].text.text')" = "⏱ *当日*: 🐻 ↘ — 信用買いの建値で戻り売り" ]
  [ "$(printf '%s' "$p" | jq -r '.brief_body | split("\n")[1]')" = "⏱ *当日*: 🐻 ↘ — 信用買いの建値で戻り売り" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[-1].text.text')" = "$(printf '⏱ *当日の需給*\n・寄りは先物安で売り先行\n・上値は建値で重い\n・反転: 建値を出来高で抜ける')" ]
}

@test "day: null day adds no block and no section" {
  jq -n '{status:"brief",headline:"HEAD",lean:null,materials:[],technical:[],bull:[],bear:["risk point"],watch:[],day:null}' \
    > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.blocks | length')" -eq 1 ]
  printf '%s' "$p" | jq -e '.details.text | test("当日") | not' >/dev/null
}

# === numbers: 数値行 (numctx の実在値から決定論で組み、親の context block に貼る) ===

# numctx-file 付きで実行するヘルパ。$1=numctx JSON
run_pb_ctx() {
  local ctx="$1"
  local f="$BATS_TEST_TMPDIR/brief.json" nf="$BATS_TEST_TMPDIR/numctx.json"
  local forced='{"rows":[]}'
  [[ -n "${FETCH_FORCED_JSON:-}" ]] && forced="$FETCH_FORCED_JSON"
  write_brief "HEAD" "2026-08-05 t" "a" | jq "${2:-.}" > "$f"
  printf '%s' "$ctx" > "$nf"
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 \
    FETCH_FORCED_JSON="$forced" FETCH_REBALANCE_JSON='{"ok":true,"note":""}' \
    bash "$SCRIPT" 285A "$f" "" "$nf" 2>&1
}

# payload の context block の本文を返す (無ければ空)。
numbers_text() {
  payload_for "/slack/post" | jq -r '.blocks[] | select(.type == "context") | .elements[0].text'
}

# 現在の行と確定足の行が親の headline の直後の context block に分かれて載る。
# 確定足の行は RSI14・ATR%・出来高倍率だけで、MA5・レンジ位置・ATR 平常比・OBV・CMF は載らない
@test "numbers: full numctx renders current and confirmed lines in one context block" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},
               "daily":{"status":"ok","latest_date":"2026-10-26","close":9900,"ma5":9800,"ma25":9700,
                        "ma25_dev_pct":2.3,"rsi_14":72,"range_low_20d":9000,"range_high_20d":10200,
                        "range_pct":85,"atr_pct":2.4,"atr_vs_baseline":1.31,"vol_x_20d":1.9,
                        "vol_x_20d_intraday":null,"obv_trend":"rising","cmf_20d":0.12}}'
  [ "$status" -eq 0 ]
  [ "$(payload_for "/slack/post" | jq -r '.blocks | map(.type) | join(",")')" = "section,context" ]
  [ "$(payload_for "/slack/post" | jq -r '[.details.blocks[] | select(.type == "context")] | length')" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 20日高値 10200（+2%%）\n現在: 現値 10000\n下値: MA25 9700（-3%%） / 20日安値 9000（-10%%）\n10/26 確定足: RSI14 72 / ATR 2.4%% / 出来高 1.9倍')" ]
}

# ザラ場中の出来高ペースは現在の行に載せ、確定足の行には出来高を載せない
@test "numbers: intraday volume pace goes on the current line" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},
               "daily":{"status":"ok","latest_date":"2026-10-26","rsi_14":40,
                        "vol_x_20d":1.9,"vol_x_20d_intraday":0.8}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000 / 出来高 当日ペース0.8倍\n10/26 確定足: RSI14 40')" ]
}

# prices が無ければ現値は daily.close にフォールバックし、null のフィールドは省かれる
@test "numbers: null fields are omitted and close is the price fallback" {
  run_pb_ctx '{"daily":{"close":9900,"ma5":null,"ma25":9700,
                        "range_low_20d":null,"range_high_20d":10200,"atr_pct":null}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 20日高値 10200（+3%%）\n現在: 現値 9900\n下値: MA25 9700（-2%%）')" ]
}

# MA75・52週高値・安値は上値・下値に、TOPIX比 20日・予想PER は中期の行に載る
@test "numbers: medium-term line from trend, relative and valuation" {
  run_pb_ctx '{"prices":{"latest":{"price":31440}},
               "trend":{"status":"ok","ma75":33727.47,"ma75_dev_pct":-6.8,"high_52w":41990,"from_high_52w_pct":-25.1,
                        "low_52w":18270,"from_low_52w_pct":72.1},
               "relative":{"status":"ok","returns":[{"days":5,"excess_pct":-10},{"days":20,"excess_pct":-17.8}]},
               "valuation":{"status":"ok","per":30.6}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: MA75 33727.47（+7.3%%） / 52週高値 41990（+33.6%%）\n現在: 現値 31440\n下値: 52週安値 18270（-41.9%%）\n中期: TOPIX比 20日 -17.8%% / 予想PER 30.6倍')" ]
}

# trend が insufficient なら中期の行には TOPIX比と PER だけ残る
@test "numbers: insufficient trend keeps only relative and PER" {
  run_pb_ctx '{"trend":{"status":"insufficient"},
               "relative":{"status":"ok","returns":[{"days":20,"excess_pct":3.2}]},
               "valuation":{"status":"unavailable"}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n中期: TOPIX比 20日 +3.2%%')" ]
}

# 需給の行 (信用倍率と集計基準日) は中期の行の下に載る
@test "numbers: supply line shows margin ratio with its week date" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},
               "valuation":{"status":"ok","per":30.6},
               "margin":{"status":"ok","latest_date":"2026-11-20","ratio":3.42,"long_qty":360000,"short_qty":105000}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000\n中期: 予想PER 30.6倍\n需給: 信用倍率 3.42倍（11/20 時点）')" ]
}

# 証金は信用倍率の後ろに融資残・貸株残の前日比だけを、1 万株以上は万株で符号つきで載せる
@test "numbers: supply line appends daily JSF balance after the margin ratio" {
  run_pb_ctx '{"margin":{"status":"ok","latest_date":"2026-11-20","ratio":2.73,
               "jsf":{"date":"2026-11-25","loan_qty":446700,"loan_chg":23100,"lend_qty":100,"lend_chg":-5900}}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n需給: 信用倍率 2.73倍（11/20 時点） / 証金 前日比 融資残 +2.3万株・貸株残 -5900株（11/25 時点）')" ]
}

# 節目は現値より上を上値、下を下値に分け、現値に近い順に並べて現在の行を挟む
@test "numbers: levels split into upper and lower ladders around the current line" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},
               "daily":{"status":"ok","latest_date":"2026-11-26","high":10200,"low":9800,"close":9900},
               "margin":{"status":"ok","latest_date":"2026-11-20","ratio":null,
                         "long_cost":10500,"long_cost_dev_pct":-4.8,"short_cost":9000,"short_cost_dev_pct":11.1}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10200（+2%%） / 信用買い推定建値 10500（+5%%）\n現在: 現値 10000\n下値: 11/26 安値 9800（-2%%） / 信用売り推定建値 9000（-10%%）')" ]
}

# 現値と同じ節目は出さず、片側に節目が無ければその行は付かない
@test "numbers: a level equal to the price is dropped and an empty side adds no line" {
  run_pb_ctx '{"daily":{"status":"ok","latest_date":"2026-11-26","high":10230,"low":9800,"close":9800}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10230（+4.4%%）\n現在: 現値 9800')" ]
}

# 現値の 1% 以内に隣り合う節目は「重なり」にまとめ、LLM が選んだ節目に ◎ を付ける
@test "numbers: nearby levels merge as an overlap and the picked levels get a mark" {
  local ctx='{"prices":{"latest":{"price":10000}},
              "daily":{"status":"ok","latest_date":"2026-11-26","high":10200,"low":9700,"ma25":9900,"range_high_20d":10250}}'
  run_pb_ctx "$ctx" '. + {support: "ma25", resistance: "range_high_20d"}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: ◎11/26 高値 10200・20日高値 10250（+2%%・重なり）\n現在: 現値 10000\n下値: ◎MA25 9900（-1%%） / 11/26 安値 9700（-3%%）')" ]
}

# 現値の反対側にある節目を選んでも ◎ は付かない
@test "numbers: a pick on the wrong side of the price gets no mark" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},"daily":{"status":"ok","latest_date":"2026-11-26","high":10200,"low":9700}}' \
    '. + {support: "prior_high", resistance: null}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10200（+2%%）\n現在: 現値 10000\n下値: 11/26 安値 9700（-3%%）')" ]
}

LADDER_CTX='{"prices":{"latest":{"price":10000}},
             "daily":{"status":"ok","latest_date":"2026-11-26","high":10200,"low":9800,"ma25":9500,
                      "range_high_20d":10500,"range_low_20d":9000},
             "trend":{"status":"ok","ma75":10800,"high_52w":12000,"low_52w":8000}}'

# 節目は片側で現値に近い 2 つまでに切る
@test "numbers: each ladder keeps only the two nearest levels" {
  run_pb_ctx "$LADDER_CTX"
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10200（+2%%） / 20日高値 10500（+5%%）\n現在: 現値 10000\n下値: 11/26 安値 9800（-2%%） / MA25 9500（-5%%）')" ]
}

# 重なりは 1 つと数え、まとめた後の近い 2 つを残す
@test "numbers: an overlap counts as one level in the limit" {
  run_pb_ctx "$(printf '%s' "$LADDER_CTX" | jq -c '.daily.range_high_20d = 10250')"
  [ "$status" -eq 0 ]
  numbers_text | grep -qxF "上値: 11/26 高値 10200・20日高値 10250（+2%・重なり） / MA75 10800（+8%）"
}

# LLM が選んだ節目は 3 つ目以降でも ◎ 付きで残す
@test "numbers: a picked level beyond the two nearest is kept" {
  run_pb_ctx "$LADDER_CTX" '. + {support: "low_52w", resistance: "ma75"}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10200（+2%%） / 20日高値 10500（+5%%） / ◎MA75 10800（+8%%）\n現在: 現値 10000\n下値: 11/26 安値 9800（-2%%） / MA25 9500（-5%%） / ◎52週安値 8000（-20%%）')" ]
}

# 週次の倍率が無くても証金の前日比だけで需給の行が付く
@test "numbers: supply line shows JSF balance alone without a margin ratio" {
  run_pb_ctx '{"margin":{"status":"ok","rows_n":0,"jsf":{"date":"2026-11-25","loan_qty":124600,"loan_chg":0}}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n需給: 証金 前日比 融資残 ±0株（11/25 時点）')" ]
}

# 倍率が null (売り残ゼロなど) や margin が unavailable なら需給の行は付かない
@test "numbers: null ratio or unavailable margin adds no supply line" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},"margin":{"status":"ok","latest_date":"2026-11-20","ratio":null}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000')" ]
  run_pb_ctx '{"prices":{"latest":{"price":10000}},"margin":{"status":"unavailable"}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000')" ]
}

# 値が 1 つも無ければ context block ごと付かない
@test "numbers: all-null numctx appends no block" {
  run_pb_ctx '{"daily":{"close":null,"ma5":null,"ma25":null,
                        "range_low_20d":null,"range_high_20d":null,"atr_pct":null}}'
  [ "$status" -eq 0 ]
  [ -z "$(numbers_text)" ]
}

# numctx-file を渡さなければ context block は付かない
@test "numbers: omitted numctx-file appends no block" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/b.json"
  run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  [ -z "$(numbers_text)" ]
}

# daily が stale なら確定足の行は付かず、現値だけ残る
@test "numbers: stale daily drops the confirmed line" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},"daily":{"status":"stale","latest_date":"2026-10-20"}}'
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000')" ]
}

PACE_CTX='{"prices":{"latest":{"price":10000}},
           "daily":{"status":"ok","volume_pace":{"status":"ok","current_band":{"from":"09:00","to":"09:15"},
                    "per_sec_now":1000,"pace_x":null,"per_sec_today":null,"profile":"intraday"}}}'

# 板目安の行は現在の行の直後に、今の時間帯の秒間と 1 分ぶん・5 分ぶんを万株で載せる
@test "numbers: board guide line follows the current line" {
  run_pb_ctx "$(printf '%s' "$PACE_CTX" | jq -c '.daily += {latest_date: "2026-11-26", high: 10200, low: 9800}')"
  [ "$status" -eq 0 ]
  [ "$(numbers_text)" = "$(printf '📐 *数値*\n上値: 11/26 高値 10200（+2%%）\n現在: 現値 10000\n板目安（09:00-09:15）: 秒間 1000株 — 1分ぶん 6万株・5分ぶん 30万株\n下値: 11/26 安値 9800（-2%%）')" ]
}

# 1 分ぶん・5 分ぶんは 100 株単位に丸め、1 万株未満は株、以上は万株で書く
@test "numbers: board guide rounds to 100-share lots in the supply-line unit" {
  run_pb_ctx "$(printf '%s' "$PACE_CTX" | jq -c '.daily.volume_pace.per_sec_now = 37')"
  [ "$status" -eq 0 ]
  numbers_text | grep -qxF "板目安（09:00-09:15）: 秒間 37株 — 1分ぶん 2200株・5分ぶん 1.1万株"
}

# 当日ペースがあれば当日ペースで割り増した秒間を添え、1 分ぶん・5 分ぶんもそれで求める
@test "numbers: board guide uses today's pace when present" {
  run_pb_ctx "$(printf '%s' "$PACE_CTX" | jq -c '.daily.volume_pace += {pace_x: 1.5, per_sec_today: 1500}')"
  [ "$status" -eq 0 ]
  numbers_text | grep -qxF "板目安（09:00-09:15）: 秒間 1000株 — 1分ぶん 9万株・5分ぶん 45万株 / 当日ペース 1.5倍なら秒間 1500株"
}

# profile が flat なら時間帯の偏りを反映していない旨を添える
@test "numbers: flat profile adds a note to the board guide" {
  run_pb_ctx "$(printf '%s' "$PACE_CTX" | jq -c '.daily.volume_pace.profile = "flat"')"
  [ "$status" -eq 0 ]
  numbers_text | grep -qxF "板目安（09:00-09:15）: 秒間 1000株 — 1分ぶん 6万株・5分ぶん 30万株（時間帯の偏り未反映）"
}

# insufficient・per_sec_now が null・daily が ok でない・volume_pace が無いときは板目安の行が付かない
@test "numbers: board guide is omitted without a usable volume pace" {
  local ctx
  for ctx in \
    "$(printf '%s' "$PACE_CTX" | jq -c '.daily.volume_pace = {status: "insufficient", current_band: {from: "09:00", to: "09:15"}, per_sec_now: null, pace_x: null, per_sec_today: null, profile: null}')" \
    "$(printf '%s' "$PACE_CTX" | jq -c '.daily.volume_pace.per_sec_now = null')" \
    "$(printf '%s' "$PACE_CTX" | jq -c '.daily.status = "stale"')" \
    "$(printf '%s' "$PACE_CTX" | jq -c 'del(.daily.volume_pace)')"; do
    run_pb_ctx "$ctx"
    [ "$status" -eq 0 ]
    [ "$(numbers_text)" = "$(printf '📐 *数値*\n現在: 現値 10000')" ]
  done
}

# 数値行は brief_body (briefs 保存分) には含めない
@test "numbers: number lines are not part of brief_body" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},"daily":{"status":"ok","latest_date":"2026-10-26","rsi_14":72}}'
  [ "$status" -eq 0 ]
  numbers_text | grep -q "RSI14 72"
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.brief_body | test("RSI14|現値")')" = "false" ]
}

# 観測行は親ではなく details に載り、数値の context block は親に残る
@test "numbers: observations stay in details while numbers stay in the parent" {
  FETCH_FORCED_JSON='{"rows":[{"stance":"building","summary":"toss 285A"}]}' \
    run_pb_ctx '{"prices":{"latest":{"price":10000}}}'
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("強制フロー観測")' >/dev/null
  [ "$(printf '%s' "$p" | jq -r '.blocks[-1].type')" = "context" ]
}

# === bollinger: daily.bollinger から組むボリバンの行 (details に 1 section) =====

BB_CTX='{"prices":{"latest":{"price":10000}},
         "daily":{"status":"ok","latest_date":"2026-11-27",
                  "bollinger":{"state":"squeeze","middle":10000,"upper":10320.5,"lower":9679.5,
                               "width_pct":6.42,"width_pctile":5,"atr":150,
                               "scenarios":[
                                 {"case":"upper","close":10320.5,"middle":10016,"upper":10400,"lower":9632,"width_pct":7.67,"width_chg_pct":19.5},
                                 {"case":"plus_atr","close":10150,"middle":10008,"upper":10350,"lower":9666,"width_pct":6.83,"width_chg_pct":6.4},
                                 {"case":"flat","close":10000,"middle":10000,"upper":10300,"lower":9700,"width_pct":6,"width_chg_pct":-6.5},
                                 {"case":"minus_atr","close":9850,"middle":9992,"upper":10330,"lower":9654,"width_pct":6.77,"width_chg_pct":5.5},
                                 {"case":"lower","close":9679.5,"middle":9984,"upper":10368,"lower":9600,"width_pct":7.69,"width_chg_pct":19.8}],
                               "expand_above":10210,"expand_below":9790,
                               "break_above":10370,"break_below":9630}}}'

# details のうちボリバンの section の本文を返す (無ければ空)。
bollinger_text() {
  payload_for "/slack/post" | jq -r '.details.blocks[] | .text.text | select(startswith("📊 *ボリバン*"))'
}

# 状態・現在のバンド・拡大と抜けの境目が numctx の値のまま 1 section に載り、終値ごとの幅の変化は載らない
@test "bollinger: state, bands and thresholds render as one details section without scenarios" {
  run_pb_ctx "$BB_CTX"
  [ "$status" -eq 0 ]
  [ "$(bollinger_text)" = "$(printf '📊 *ボリバン*: スクイーズ（11/27 確定足）\n幅 6.42%%（120日分位 5） / 中心 10000 / 上限 10320.5 / 下限 9679.5\n翌営業日の終値が 10210 超か 9790 未満で幅が広がる\n翌営業日の終値が 10370 超で上抜け、9630 未満で下抜け')" ]
  local p; p="$(payload_for "/slack/post")"
  # 本文グループ (新着・強気) の後ろに付く
  [ "$(printf '%s' "$p" | jq -r '.details.blocks | length')" -eq 3 ]
  printf '%s' "$p" | jq -e '.details.blocks[2].text.text | startswith("📊 *ボリバン*")' >/dev/null
  printf '%s' "$p" | jq -e '.details.text | test("ボリバン")' >/dev/null
  # 親の数値行にも brief_body にも載らない
  [ "$(printf '%s' "$p" | jq -r '[.blocks[] | tostring | select(test("ボリバン"))] | length')" -eq 0 ]
  [ "$(printf '%s' "$p" | jq -r '.brief_body | test("ボリバン")')" = "false" ]
}

# 上限沿いのウォークは状態名を日本語で出す
@test "bollinger: walking_upper renders as an upper band walk" {
  run_pb_ctx "$(printf '%s' "$BB_CTX" | jq -c '.daily.bollinger.state = "walking_upper"')"
  [ "$status" -eq 0 ]
  bollinger_text | head -n1 | grep -qxF "📊 *ボリバン*: 上限沿いのバンドウォーク（11/27 確定足）"
}

# state が insufficient なら行を出さない
@test "bollinger: insufficient state adds no section" {
  run_pb_ctx '{"prices":{"latest":{"price":10000}},
               "daily":{"status":"ok","latest_date":"2026-11-27","bollinger":{"state":"insufficient"}}}'
  [ "$status" -eq 0 ]
  [ -z "$(bollinger_text)" ]
  [ "$(payload_for "/slack/post" | jq -r '.details.text | test("ボリバン")')" = "false" ]
}

# daily が ok でなければ bollinger があっても行を出さず、daily が無くても出さない
@test "bollinger: non-ok or absent daily adds no section" {
  run_pb_ctx "$(printf '%s' "$BB_CTX" | jq -c '.daily.status = "stale"')"
  [ "$status" -eq 0 ]
  [ -z "$(bollinger_text)" ]
  run_pb_ctx '{"prices":{"latest":{"price":10000}}}'
  [ "$status" -eq 0 ]
  [ -z "$(bollinger_text)" ]
}

# 観測行 (強制フロー) はボリバンの後ろ、details の末尾に付く
@test "bollinger: observations follow the bollinger section" {
  FETCH_FORCED_JSON='{"rows":[{"stance":"building","summary":"toss 285A"}]}' run_pb_ctx "$BB_CTX"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-2].text.text | startswith("📊 *ボリバン*")' >/dev/null
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("強制フロー観測")' >/dev/null
}

# === forced: 強制決済スコアの観測行を本文末尾に貼る (LLM には渡さない) =======

# stance!=none の行があれば最終 block に "強制フロー観測" 行が付く
@test "forced: building row appends an observation line as last block" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/b.json"
  FETCH_FORCED_JSON='{"rows":[{"stance":"building","summary":"toss warning 285A"}]}' \
    run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("強制フロー観測")' >/dev/null
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("toss warning 285A")' >/dev/null
  # 観測行は brief_body には含めない。
  [ "$(printf '%s' "$p" | jq -r '.brief_body | test("強制フロー観測")')" = "false" ]
}

# stance==none の行は何も足さない
@test "forced: none stance appends nothing" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/b.json"
  FETCH_FORCED_JSON='{"rows":[{"stance":"none","summary":"na"}]}' \
    run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[-1].text.text | test("強制フロー観測")')" = "false" ]
}

# === rebalance: 指数リバランス窓の観測行 (LLM には渡さない) ================

# /index-rebalance が note を返す日 (窓内) は観測行が末尾に付く
@test "rebalance: in-window note appends an observation line" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/b.json"
  FETCH_FORCED_JSON='{"rows":[]}' \
    FETCH_REBALANCE_JSON='{"ok":true,"note":"MSCI半期リバランス(実施=本日2026-05-29/...)"}' \
    run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("リバランス窓")' >/dev/null
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("MSCI")' >/dev/null
}

# Slack のブロックでは本文・観測行の YYYY-MM-DD が年なしの M/D になり、brief_body は年付きのまま
@test "dates: blocks drop the year while brief_body keeps it" {
  jq -n '{status:"brief",headline:"HEAD",materials:["2026-11-20 t"],bull:[],bear:[],
          watch:["2026-11-30 MSCIリバランス"]}' > "$BATS_TEST_TMPDIR/b.json"
  FETCH_FORCED_JSON='{"rows":[]}' \
    FETCH_REBALANCE_JSON='{"ok":true,"note":"MSCI半期リバランス(実施=2026-11-30/4日後)"}' \
    run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[0].text.text')" = "$(printf '🆕 *新着*\n・11/20 t')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[1].text.text')" = "$(printf '👀 *注視*\n・11/30 MSCIリバランス')" ]
  [ "$(printf '%s' "$p" | jq -r '.details.blocks[-1].text.text')" = "📅 *リバランス窓*: MSCI半期リバランス(実施=11/30/4日後)" ]
  printf '%s' "$p" | jq -e '.details.text | test("2026") | not' >/dev/null
  printf '%s' "$p" | jq -e '.brief_body | test("2026-11-20 t")' >/dev/null
}

# forced 観測 + リバランス観測が両方ある日は両方付く (順序: forced → rebalance)
@test "rebalance: forced and rebalance observations stack" {
  write_brief "HEAD" "2026-08-05 t" "a" > "$BATS_TEST_TMPDIR/b.json"
  FETCH_FORCED_JSON='{"rows":[{"stance":"building","summary":"toss 285A"}]}' \
    FETCH_REBALANCE_JSON='{"ok":true,"note":"MSCI半期リバランス(実施=本日2026-05-29/...)"}' \
    run_pb 285A "$BATS_TEST_TMPDIR/b.json"
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-2].text.text | test("強制フロー観測")' >/dev/null
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("リバランス窓")' >/dev/null
}

# === rebalance-file: 前段で並行取得した JSON ファイルを第3引数で受け取る ========

# 第3引数のファイルが窓内 note を持てば観測行が付く (FETCH_REBALANCE_JSON 未設定で経路を見る)
@test "rebalance-file: in-window note from file appends an observation line" {
  local f="$BATS_TEST_TMPDIR/brief.json" rf="$BATS_TEST_TMPDIR/rebalance.json"
  write_brief "HEAD" "2026-08-05 t" "a" > "$f"
  printf '%s' '{"ok":true,"note":"FTSE/Russellリバランス(実施=本日)"}' > "$rf"
  # FETCH_REBALANCE_JSON を空にして rebalance-file 読みの経路を通す (注入口が優先されるため)。
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 \
    FETCH_FORCED_JSON='{"rows":[]}' FETCH_REBALANCE_JSON="" \
    bash "$SCRIPT" 285A "$f" "$rf" 2>&1
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("リバランス窓")' >/dev/null
  printf '%s' "$p" | jq -e '.details.blocks[-1].text.text | test("FTSE")' >/dev/null
}

# 第3引数を省略しても (rebalance-file なし) 何も足さず正常終了する
@test "rebalance-file: omitted arg appends nothing" {
  local f="$BATS_TEST_TMPDIR/brief.json"
  write_brief "HEAD" "2026-08-05 t" "a" > "$f"
  run env WORKER_URL="http://test.invalid" POST_BRIEF_DRYRUN=1 \
    FETCH_FORCED_JSON='{"rows":[]}' FETCH_REBALANCE_JSON="" \
    bash "$SCRIPT" 285A "$f" 2>&1
  [ "$status" -eq 0 ]
  local p; p="$(payload_for "/slack/post")"
  [ "$(printf '%s' "$p" | jq -r '[.details.blocks[].text.text | select(test("リバランス窓"))] | length')" -eq 0 ]
}
