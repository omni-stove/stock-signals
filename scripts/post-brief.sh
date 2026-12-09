#!/usr/bin/env bash
# scripts/post-brief.sh
# ticker-brief の材料ブリーフを Slack に投稿し、briefs テーブルに保存させる。
#
# 設計:
#   - skill 本体に curl を叩かせない。投稿経路 (Worker /slack/post, Bearer 認証, kind 付与,
#     channel 省略, 503=Bot未設定→stdout フォールバック) は決定論的なのでこのスクリプトが持つ。
#     skill は「材料・分析・強気/弱気・方向感」を構造化出力で渡すだけ。
#   - 太字の headline・方向感・当日の傾き・数値行をサマリーとして親に投稿し、本文・ボリバン・観測行は details として親のスレッドに
#     1 通でぶら下げる (チャンネルにはサマリーだけが流れる)。
#   - 数値行 (現在の現値・出来高ペース / 今の時間帯の板目安 / 確定足の RSI・ATR・出来高倍率 /
#     上値・下値の現値に近い節目 (確定足の高安・MA・20日/52週の高安・信用の推定建値) / 中期の TOPIX比・予想PER /
#     需給の信用倍率・証金残の前日比) は LLM に
#     出させず、numctx の実在値からここで決定論で組んで親の context block に貼る。LLM が水準・指標の
#     数値を創作する余地を残さない (LLM はテクニカルの読みだけを返す)。
#   - 強制決済スコア (追証売り/踏み上げ) は eod cron が D1 に算出済み。ここで D1 から最新行を引き、
#     stance!=none のときだけ「観測事実」として本文末尾に 1 行貼る。fetch 失敗/該当なしは何も足さない。
#
# 入力:
#   $1 = ticker          (必須)
#   $2 = brief-file      (必須。ticker-brief スキルの構造化出力 (structured_output) を書いた JSON の
#                         パス。{status, headline, lean, materials[], technical[], bull[], bear[], watch[], day,
#                         support, resistance} を持つ。lean = {direction: bull|bear, basis}、day = {direction:
#                         bull|bear, basis, points[], flip}。support / resistance = 節目のキー (数値行の上値・下値)。
#                         いずれも null 可。
#                         status=no_update なら投稿も保存もせず正常終了する)
#   $3 = rebalance-file  (任意。前段ステップが /index-rebalance を並行取得して書いた JSON のパス。
#                         LLM には渡さない観測事実なので numctx とは別ファイルで運ぶ。
#                         未指定/不在/空/窓外 (note 空) なら何も貼らない)
#   $4 = numctx-file     (任意。LLM に渡したのと同じ /judge-context JSON のパス。数値行に
#                         使う。未指定/不在ならスキップ)
# 環境変数: WORKER_URL (必須), SYNC_TOKEN (任意)。
#
# 出力 (stdout): "slack ok" / "slack skipped" / "no update — skip" の 1 行。
# テスト/オフライン用の注入口: POST_BRIEF_DRYRUN=1 で curl を叩かず、組み立てた JSON
#   ペイロードを stderr に "POST <url> <json>" 形式で出すだけにする (bats が blocks を検証できる)。
#   FETCH_FORCED_JSON があれば /latest?kind=forced の curl を叩かずそれを使う (bats 用)。
#   FETCH_REBALANCE_JSON があれば rebalance-file を読まずそれを使う (bats 用)。

set -euo pipefail

TICKER="${1:?usage: post-brief.sh <ticker> <brief-file> [rebalance-file] [numctx-file]}"
BRIEF_FILE="${2:?brief-file required}"
REBAL_FILE="${3:-}"
NUMCTX_FILE="${4:-}"

: "${WORKER_URL:?WORKER_URL is required}"
[[ -f "$BRIEF_FILE" ]] || { echo "post-brief.sh: brief-file not found: $BRIEF_FILE" >&2; exit 1; }

# structured_output JSON を読む。空/不正 JSON はブリーフ不成立として落とす (投稿も保存もしない)。
BRIEF_JSON="$(cat "$BRIEF_FILE")"
printf '%s' "$BRIEF_JSON" | jq -e . >/dev/null 2>&1 || {
  echo "post-brief.sh: brief-file is not valid JSON: $BRIEF_FILE" >&2; exit 1; }
BRIEF_JSON="$(printf '%s' "$BRIEF_JSON" | jq -c .)"

# status=no_update は「新着も特筆事項も無し」の正常出口。投稿も保存もしない。
STATUS="$(printf '%s' "$BRIEF_JSON" | jq -r '.status // "brief"')"
if [[ "$STATUS" == "no_update" ]]; then
  echo "no update — skip"
  exit 0
fi

# headline = Slack 1 行目。brief のとき必須。
HEADLINE="$(printf '%s' "$BRIEF_JSON" | jq -r '.headline // ""')"
[[ -n "$HEADLINE" && "$HEADLINE" != "null" ]] || {
  echo "post-brief.sh: empty headline in $BRIEF_FILE" >&2; exit 1; }

# 本文を見出し付きのセクションごとの文字列に組む: 🆕 新着 (見出しのみ) / 📈 テクニカル /
# 強気 / 弱気 / 👀 注視。項目が無いセクションは出さず、1 セクション 1 section block になる。
SECTIONS_JSON="$(printf '%s' "$BRIEF_JSON" | jq -c '
  def group($heading): if length == 0 then empty else ([$heading] + .) | join("\n") end;
  def bullets: map("・" + .);
  [ ((.materials // []) | bullets | group("🆕 *新着*")),
    ((.technical // []) | bullets | group("📈 *テクニカル*")),
    ((.bull // []) | bullets | group("*強気*")),
    ((.bear // []) | bullets | group("*弱気*")),
    ((.watch // []) | bullets | group("👀 *注視*")),
    (if .day == null then empty else
      (((.day.points // []) | bullets)
       + (if (.day.flip // "") != "" then ["・反転: " + .day.flip] else [] end))
      | group("⏱ *当日の需給*") end) ]')"
BODY="$(printf '%s' "$SECTIONS_JSON" | jq -r 'join("\n")')"
[[ -n "$BODY" ]] || { echo "post-brief.sh: empty body in $BRIEF_FILE" >&2; exit 1; }

# 方向感の 1 行: 「🧭 *方向感*: 🐂 ↗ — <basis>」 / 「🧭 *方向感*: 🐻 ↘ — <basis>」。lean が null なら空文字。
LEAN_LINE="$(printf '%s' "$BRIEF_JSON" | jq -r '
  ({bull:"🐂 ↗",bear:"🐻 ↘"}[.lean.direction? // ""]) as $dir
  | if $dir == null then "" else
    "🧭 *方向感*: \($dir)" + (if (.lean.basis // "") != "" then " — \(.lean.basis)" else "" end)
  end')"

# 当日の傾きの 1 行: 「⏱ *当日*: 🐂 ↗ — <basis>」。day が null なら空文字。
DAY_LINE="$(printf '%s' "$BRIEF_JSON" | jq -r '
  ({bull:"🐂 ↗",bear:"🐻 ↘"}[.day.direction? // ""]) as $dir
  | if $dir == null then "" else
    "⏱ *当日*: \($dir)" + (if (.day.basis // "") != "" then " — \(.day.basis)" else "" end)
  end')"

# briefs テーブルに保存する本文 = LLM 由来の内容のみ (数値行・観測行はここから導出可能なので含めない)。
# position-report が建玉銘柄の最新材料としてこれを読む。
BRIEF_BODY="$(printf '%s\n' "$LEAN_LINE" "$DAY_LINE" "$BODY" | sed '/^$/d')"

# --- 数値行 (決定論): numctx の実在値から組み、親の context block に貼る ----
# 📐 数値 の見出しの下に 7 行。現在 = 現値 (prices.latest.price、closed なら daily.close) と当日ペース出来高。
# 板目安 = daily.volume_pace の今の時間帯の平常秒間出来高と、その 1 分ぶん・5 分ぶんを 100 株単位に丸めた株数。
# 1 分ぶんは食い切るのに 1 分かかる板 (反発・抵抗になりうる厚さ)、5 分ぶんは簡単には抜けない壁の物差し。
# 当日ペースがあれば当日ペースで割り増した秒間を添え、1 分ぶん・5 分ぶんもそれで求める。
# profile=flat なら時間帯の偏りを反映していない旨を添える。daily が ok でないか、volume_pace が無いか
# insufficient か、per_sec_now が null (板寄せの時間帯) なら出さない。現在の行の直後に置く。
# 上値 / 下値 = 節目 (daily の確定足の高値・安値・MA25・20日高値・安値、trend の MA75・52週高値・安値、
# 信用買い残・売り残の推定建値) を現値より上と下に分け、現値に近い順に現値からの距離 (%) を添える。
# 隣り合う節目の差が現値の LEVEL_OVERLAP_PCT% 以内なら 1 つにまとめて「重なり」と付ける。現値と同じ節目は出さない。
# まとめた後の節目を片側 LEVEL_MAX 個まで出す。LLM が support / resistance で選んだ節目には ◎ を付け、
# それより遠くても残す (LLM は節目のキーを選ぶだけで、値はここで引く)。
# 上値・現在・板目安・下値の順に並べ、値の梯子として読ませる。
# 確定足 = daily の最新確定足の RSI14・ATR%・出来高倍率。ザラ場中は前営業日の足なので、当日の値とは行を分ける。
# MA・20日高安は節目に出し、お金の流れ (OBV・CMF) は LLM の 📈 テクニカルが言葉で書くので、この行には載せない。
# 中期 = TOPIX 比 20 日超過リターン / 予想 PER。
# 需給 = 信用倍率と週次の集計基準日 (margin.latest_date)、日次の証金残 (margin.jsf) の融資残・貸株残の前日比。
# どれも値があるものだけを " / " 連結し、値が 1 つも無ければ行ごとスキップする。
# daily が insufficient/stale なら確定足の行は出さない。
# ボリバン = daily.bollinger の状態・現在のバンド・幅が広がる / バンドを抜ける翌営業日の終値の境目。
# 終値の仮定ごとの幅は引け後の bollinger-notify が出すので、ここでは出さない。
# 親ではなく details に 1 section で付ける。daily が ok でないか、state が insufficient なら出さない。
LEVEL_OVERLAP_PCT=1
LEVEL_MAX=2
NUMBERS=""
BOLLINGER=""
if [[ -n "$NUMCTX_FILE" && -s "$NUMCTX_FILE" ]] && jq -e . "$NUMCTX_FILE" >/dev/null 2>&1; then
  CURRENT_LINE="$(jq -r '
    [ ((.prices.latest.price // .daily.close) as $v | if $v != null then "現値 \($v)" else empty end),
      (.daily.vol_x_20d_intraday as $v | if $v != null then "出来高 当日ペース\($v)倍" else empty end) ]
    | if length == 0 then "" else "現在: " + join(" / ") end' "$NUMCTX_FILE")"

  BOARD_LINE="$(jq -r '
    def qty: if fabs >= 10000 then "\((. / 1000 | round) / 10)万株" else "\(.)株" end;
    def lot: (. / 100 | round) * 100;
    (.daily // {}) as $d
    | ($d.volume_pace // {}) as $v
    | if ($d.status // "ok") != "ok" or ($v.status // "insufficient") != "ok" or $v.per_sec_now == null then "" else
      ($v.pace_x != null and $v.per_sec_today != null) as $today
      | (if $today then $v.per_sec_today else $v.per_sec_now end) as $s
      | "板目安（\($v.current_band.from)-\($v.current_band.to)）: 秒間 \($v.per_sec_now)株"
        + " — 1分ぶん \($s * 60 | lot | qty)・5分ぶん \($s * 300 | lot | qty)"
        + (if $today then " / 当日ペース \($v.pace_x)倍なら秒間 \($v.per_sec_today)株" else "" end)
        + (if $v.profile == "flat" then "（時間帯の偏り未反映）" else "" end)
      end' "$NUMCTX_FILE")"

  PICKS="$(printf '%s' "$BRIEF_JSON" | jq -c '{support: (.support // null), resistance: (.resistance // null)}')"
  LEVELS="$(jq -r --argjson pick "$PICKS" --argjson near "$LEVEL_OVERLAP_PCT" --argjson max "$LEVEL_MAX" '
    def signed: "\(if . > 0 then "+" else "" end)\(.)";
    (.prices.latest.price // .daily.close) as $p
    | (if (.daily.status // "ok") == "ok" then (.daily // {}) else {} end) as $d
    | (if (.trend.status // "") == "ok" then .trend else {} end) as $t
    | (if (.margin.status // "") == "ok" then .margin else {} end) as $m
    | ($d.latest_date // "最新") as $dt
    | [ {k: "prior_high", l: "\($dt) 高値", v: $d.high},
        {k: "prior_low", l: "\($dt) 安値", v: $d.low},
        {k: "ma25", l: "MA25", v: $d.ma25},
        {k: "range_high_20d", l: "20日高値", v: $d.range_high_20d},
        {k: "range_low_20d", l: "20日安値", v: $d.range_low_20d},
        {k: "ma75", l: "MA75", v: $t.ma75},
        {k: "high_52w", l: "52週高値", v: $t.high_52w},
        {k: "low_52w", l: "52週安値", v: $t.low_52w},
        {k: "margin_long_cost", l: "信用買い推定建値", v: $m.long_cost},
        {k: "margin_short_cost", l: "信用売り推定建値", v: $m.short_cost} ]
    | map(select(.v != null)) as $lv
    | def dist: ((. / $p - 1) * 1000 | round) / 10;
      def clusters: reduce .[] as $x ([];
        if length > 0 and (((.[-1][-1].v - $x.v) / $p * 100) | fabs) <= $near
        then .[-1] += [$x] else . + [[$x]] end);
      def ladder($name; $pk): if length == 0 then "" else
        "\($name): " + (clusters | to_entries
          | map(select(.key < $max or (.value | any(.k == $pk))) | .value) | map(
          (if any(.k == $pk) then "◎" else "" end)
          + (map("\(.l) \(.v)") | join("・"))
          + "（\(.[0].v | dist | signed)%" + (if length > 1 then "・重なり" else "" end) + "）") | join(" / ")) end;
    if $p == null then "\t"
    else ($lv | map(select(.v > $p)) | sort_by(.v) | ladder("上値"; $pick.resistance)) + "\t"
       + ($lv | map(select(.v < $p)) | sort_by(-.v) | ladder("下値"; $pick.support)) end' "$NUMCTX_FILE")"
  UPPER_LINE="${LEVELS%%$'\t'*}"
  LOWER_LINE="${LEVELS#*$'\t'}"

  CONFIRMED_LINE="$(jq -r '
    (.daily // {}) as $d
    | if ($d.status // "ok") != "ok" then "" else
      [ ($d.rsi_14 as $v | if $v != null then "RSI14 \($v)" else empty end),
        ($d.atr_pct as $v | if $v != null then "ATR \($v)%" else empty end),
        (if $d.vol_x_20d_intraday == null and $d.vol_x_20d != null then "出来高 \($d.vol_x_20d)倍" else empty end) ]
      | if length == 0 then ""
        else "\($d.latest_date // "最新") 確定足: " + join(" / ") end
      end' "$NUMCTX_FILE")"

  MEDIUM_LINE="$(jq -r '
    def signed: "\(if . > 0 then "+" else "" end)\(.)";
    ((.relative.returns // []) | map(select(.days == 20)) | .[0]) as $r20
    | [ (if $r20 != null then "TOPIX比 20日 \($r20.excess_pct | signed)%" else empty end),
        (if (.valuation.status // "") == "ok" and .valuation.per != null then "予想PER \(.valuation.per)倍" else empty end) ]
    | if length == 0 then "" else "中期: " + join(" / ") end' "$NUMCTX_FILE")"

  SUPPLY_LINE="$(jq -r '
    def qty: if fabs >= 10000 then "\((. / 1000 | round) / 10)万株" else "\(.)株" end;
    def signed_qty: if . > 0 then "+\(qty)" elif . == 0 then "±0株" else qty end;
    (if (.margin.status // "") == "ok" then .margin else {} end) as $m
    | ($m.jsf // {}) as $j
    | [ (if $m.ratio != null
         then "信用倍率 \($m.ratio)倍" + (if $m.latest_date != null then "（\($m.latest_date) 時点）" else "" end)
         else empty end),
        ([ ($j.loan_chg as $v | if $v != null then "融資残 \($v | signed_qty)" else empty end),
           ($j.lend_chg as $v | if $v != null then "貸株残 \($v | signed_qty)" else empty end) ]
         | if length == 0 then empty
           else "証金 前日比 " + join("・") + (if $j.date != null then "（\($j.date) 時点）" else "" end) end) ]
    | if length == 0 then "" else "需給: " + join(" / ") end' "$NUMCTX_FILE")"

  NUMBERS="$(printf '%s\n' "$UPPER_LINE" "$CURRENT_LINE" "$BOARD_LINE" "$LOWER_LINE" "$CONFIRMED_LINE" "$MEDIUM_LINE" "$SUPPLY_LINE" | sed '/^$/d')"
  NUMBERS="${NUMBERS:+📐 *数値*
${NUMBERS}}"

  BOLLINGER="$(jq -r '
    (.daily // {}) as $d
    | ($d.bollinger // {}) as $b
    | if ($d.status // "ok") != "ok" or ($b.state // "insufficient") == "insufficient" then "" else
      ({squeeze:"スクイーズ",expanding:"拡大",contracting:"収縮",
        walking_upper:"上限沿いのバンドウォーク",walking_lower:"下限沿いのバンドウォーク",
        normal:"平常"}[$b.state] // $b.state) as $state
      | [ "📊 *ボリバン*: \($state)（\($d.latest_date // "最新") 確定足）",
          ([ (if $b.width_pct != null
              then "幅 \($b.width_pct)%" + (if $b.width_pctile != null then "（120日分位 \($b.width_pctile)）" else "" end)
              else empty end),
             ($b.middle as $v | if $v != null then "中心 \($v)" else empty end),
             ($b.upper as $v | if $v != null then "上限 \($v)" else empty end),
             ($b.lower as $v | if $v != null then "下限 \($v)" else empty end) ]
           | if length == 0 then empty else join(" / ") end),
          (if $b.expand_above != null and $b.expand_below != null
           then "翌営業日の終値が \($b.expand_above) 超か \($b.expand_below) 未満で幅が広がる" else empty end),
          (if $b.break_above != null and $b.break_below != null
           then "翌営業日の終値が \($b.break_above) 超で上抜け、\($b.break_below) 未満で下抜け" else empty end) ]
      | join("\n")
      end' "$NUMCTX_FILE")"
fi

# --- 強制決済スコアの観測行を D1 から引く (LLM には渡さない。投稿末尾に貼るだけ) -----
# stance!=none の最新行があれば summary を取り出す。fetch 失敗・行なし・stance==none は空文字。
# AUTH 配列は SYNC_TOKEN があるときだけ要素を持つ。空配列を "${A[@]}" 展開すると set -u で落ち、
# "${A[@]:-}" だと空文字引数を curl に渡して blank-argument エラーになる。よって非空のときだけ展開する。
AUTH=()
[[ -n "${SYNC_TOKEN:-}" ]] && AUTH=(-H "Authorization: Bearer ${SYNC_TOKEN}")
if [[ -n "${FETCH_FORCED_JSON:-}" ]]; then
  FORCED_RAW="$FETCH_FORCED_JSON"
elif [[ ${#AUTH[@]} -gt 0 ]]; then
  FORCED_RAW="$(curl -sf "${AUTH[@]}" "${WORKER_URL%/}/latest?kind=forced&code=$TICKER&n=1" 2>/dev/null || true)"
else
  FORCED_RAW="$(curl -sf "${WORKER_URL%/}/latest?kind=forced&code=$TICKER&n=1" 2>/dev/null || true)"
fi
FORCED_LINE=""
if printf '%s' "$FORCED_RAW" | jq -e . >/dev/null 2>&1; then
  FORCED_LINE="$(printf '%s' "$FORCED_RAW" | jq -r '
    (.rows[0] // {}) as $r |
    if ($r.stance // "none") != "none" then ($r.summary // "") else "" end')"
fi
# 観測行を足す (空なら何もしない)。ブリーフ本文と視覚的に分けるため接頭辞を付ける。
OBSERVATIONS=""
if [[ -n "$FORCED_LINE" ]]; then
  OBSERVATIONS="🧱 *強制フロー観測*: ${FORCED_LINE}"
fi

# --- 指数リバランス窓の観測行 (LLM には渡さない。投稿末尾に貼るだけ) ----------
# リバランスは「その日の値動きと無関係に引けへパッシブ売買が集中する」時間アノマリー。forced と同じく
# LLM には渡さず、窓に入っていれば観測事実として本文末尾に貼る。
# 日付計算は Worker /index-rebalance (event-context.ts) が JST 今日で行う。取得はこのスクリプトでは
# なく前段ステップが judge-context と並行に済ませ、その JSON を rebalance-file 経由で受け取る。
# ここで curl は叩かない (numctx と保存場所を分けて LLM に混ざらないようにするため)。
if [[ -n "${FETCH_REBALANCE_JSON:-}" ]]; then
  REBAL_RAW="$FETCH_REBALANCE_JSON"
elif [[ -n "$REBAL_FILE" && -s "$REBAL_FILE" ]]; then
  REBAL_RAW="$(cat "$REBAL_FILE")"
else
  REBAL_RAW=""
fi
REBAL_LINE=""
if printf '%s' "$REBAL_RAW" | jq -e . >/dev/null 2>&1; then
  REBAL_LINE="$(printf '%s' "$REBAL_RAW" | jq -r '.note // ""')"
fi
if [[ -n "$REBAL_LINE" ]]; then
  OBSERVATIONS="${OBSERVATIONS:+${OBSERVATIONS}
}📅 *リバランス窓*: ${REBAL_LINE}"
fi

# 親 = 太字の headline → 方向感 → 当日 → 数値行 (context block)。
# details = 本文グループ → ボリバン (複数行で 1 section) → 観測行 (1 行 1 section)。
# LLM 由来の文字列はリテラル "\n" を本物の改行へ正規化する (どちらで来ても同じ結果になる)。
# brief_body は LLM 由来の本文素テキスト。Worker /slack/post が briefs テーブルに upsert する。
# Slack に見せるブロックだけ YYYY-MM-DD を年なし・ゼロ埋めなしの M/D にする (noyear)。text と brief_body は briefs に
# 保存されて position-report の LLM 入力に回り、年をまたぐ日付を取り違えないよう年付きのまま渡す。
DETAILS_TEXT="$(printf '%s\n' "$BODY" "$BOLLINGER" "$OBSERVATIONS" | sed '/^$/d')"
PAYLOAD="$(jq -n \
  --arg ticker "$TICKER" \
  --arg headline "$HEADLINE" \
  --argjson sections "$SECTIONS_JSON" \
  --arg bollinger "$BOLLINGER" \
  --arg observations "$OBSERVATIONS" \
  --arg numbers "$NUMBERS" \
  --arg lean "$LEAN_LINE" \
  --arg day "$DAY_LINE" \
  --arg brief_body "$BRIEF_BODY" \
  --arg details_text "$DETAILS_TEXT" \
  'def noyear: gsub("(?<![0-9])20[0-9]{2}-(?<m>[0-9]{2})-(?<d>[0-9]{2})(?![0-9])"; "\(.m | tonumber)/\(.d | tonumber)");
  def section: {type:"section", text:{type:"mrkdwn", text:noyear}};
  def bold: "*" + gsub("\\*"; "") + "*";
  {
    ticker: $ticker,
    kind: "ticker-brief",
    text: $headline,
    brief_body: $brief_body,
    blocks: ([$headline | bold | section]
      + (if $lean == "" then [] else [$lean | section] end)
      + (if $day == "" then [] else [$day | section] end)
      + (if $numbers == "" then [] else [{type:"context", elements:[{type:"mrkdwn", text:($numbers | noyear)}]}] end)),
    details: {
      text: ($details_text | noyear),
      blocks: (($sections | map(gsub("\\\\n"; "\n") | section))
        + (if $bollinger == "" then [] else [$bollinger | section] end)
        + [$observations | gsub("\\\\n"; "\n") | split("\n")[] | select(length > 0) | section])
    }
  }')"

# テスト/オフライン用の注入口: POST_BRIEF_DRYRUN=1 で curl を叩かず、組み立てた payload を
# stderr に出して "slack skipped" を返す。本物の呼び出しでは curl を使う。
if [[ "${POST_BRIEF_DRYRUN:-}" == "1" ]]; then
  printf 'POST %s %s\n' "${WORKER_URL%/}/slack/post" "$(jq -c . <<<"$PAYLOAD")" >&2
  echo "slack skipped"
  exit 0
fi

# /slack/post は SLACK_BOT_TOKEN 未設定なら 503 (スレッド機能オフ)。その場合は投稿せず
# headline+本文を stdout に出して "slack skipped" を返す (ブリーフ自体は失わない)。
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' \
  -X POST "${WORKER_URL%/}/slack/post" \
  "${AUTH[@]}" -H 'Content-Type: application/json' \
  -d "$PAYLOAD" 2>/dev/null || echo "000")"

if [[ "$HTTP_CODE" == "200" ]]; then
  echo "slack ok"
else
  printf '%s\n' "$HEADLINE" "$LEAN_LINE" "$DAY_LINE" "$NUMBERS" "$DETAILS_TEXT" | sed '/^$/d'
  echo "slack skipped (HTTP ${HTTP_CODE})"
fi
