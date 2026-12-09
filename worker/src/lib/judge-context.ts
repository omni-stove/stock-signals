// ticker-brief / crash-scenario / slack-reply に渡す「数値コンテキスト」を組み立てる純粋関数群。
//
// 設計:
//   - 取得 (D1 read) は routes/judge-context.ts が行い、ここは「生 rows → 正規化済みブロック」の
//     純粋関数に徹する。指標 (RSI/ATR/レンジ/MA) は indicators.ts を再利用し二重実装しない。
//   - 出力キーは snake_case。
//   - 丸め: long_chg/short_chg は floor1 (小数第1位切り捨て)。

import { computeBollinger } from "./bollinger";
import type { ConsensusMention } from "./consensus-mentions";
import {
	computeDailyIndicators,
	type DailyRow,
	maDevPct,
	withMovingAverages,
} from "./indicators";
import {
	avgCost,
	type CostLot,
	estimateCostLots,
	profitSharePct,
} from "./margin-cost";
import {
	classifyUsSession,
	type MacroRow,
	macroFields,
	parseUsIndexes,
	resolveUsCloseJstDate,
} from "./premarket";
import type { VolumePace } from "./volume-pace";

// (x*10|floor)/10。負値も下方向に floor。
function floor1(x: number): number {
	return Math.floor(x * 10) / 10;
}

// ザラ場中の vol_x をペース換算で出す。daily にはまだ当日行が無いので vol_x_20d は
// 前日基準のまま (確定値)。これと別に「当日累積出来高をフル換算 (÷ 経過立会率) して
// 20日平均で割った」当日ベースの倍率を intraday として渡し、ザラ場判断が前日値を
// 当日値と取り違えないようにする。経過率が小さすぎる寄り直後 (<10%) は誤差が大きいので出さない。
export interface IntradayVol {
	// 当日の累積出来高 (prices 最新スナップショット)。
	cumVolume: number | null;
	// 立会経過率 (0..1)。sessionElapsedFrac。
	elapsedFrac: number;
	// 20日平均出来高 (avgVolume20d)。
	avgVol20d: number | null;
}

const MIN_ELAPSED_FRAC = 0.1; // 寄り直後はペース換算の誤差が大きいので intraday を出さない閾値

function intradayVolX(iv: IntradayVol): number | null {
	if (
		iv.cumVolume == null ||
		iv.avgVol20d == null ||
		iv.avgVol20d <= 0 ||
		iv.elapsedFrac < MIN_ELAPSED_FRAC
	) {
		return null;
	}
	const projected = iv.cumVolume / iv.elapsedFrac; // 1日フル換算
	return floor1(projected / iv.avgVol20d);
}

// --- earnings: days_to_earnings ---------------------------------------------
export interface EarningsBlock {
	status: "ok" | "unknown";
	next_date: string | null;
	// true = 前年同期の発表日からの推定、false = JPX 決算発表予定日一覧の公表日。next_date 無しは null。
	estimated: boolean | null;
	days_to_earnings: number | null;
}

// next_date と today (YYYY-MM-DD) の暦日差と、その日付が推定か公表かを返す。next_date が無ければ unknown。
export function buildEarnings(
	nextDate: string | null | undefined,
	estimated: boolean | null | undefined,
	today: string,
): EarningsBlock {
	if (!nextDate) {
		return {
			status: "unknown",
			next_date: null,
			estimated: null,
			days_to_earnings: null,
		};
	}
	const ms =
		new Date(`${nextDate}T12:00:00Z`).getTime() -
		new Date(`${today}T12:00:00Z`).getTime();
	return {
		status: "ok",
		next_date: nextDate,
		// 列が無い・不明な行は公表日と取り違えないよう推定側に倒す。
		estimated: estimated !== false,
		days_to_earnings: Math.round(ms / 86400_000),
	};
}

// --- earnings_result: 直近に出た四半期決算の事実 -----------------------------
// 「決算が近い」(buildEarnings) と対をなす「決算が出たばかり」ブロック。earnings_quarters の
// 直近四半期の発表日から FRESH_DAYS 営業日以内を fresh とし、その四半期の前年同期比・前四半期比と、
// 通期会社予想に対する累計進捗率を出す。コンセンサスの数値は収集していないので beat/miss は判定せず、
// 株探記事が市場予想比に触れた文があれば route が consensus_mentions として出典付きで足す。

// earnings_quarters の1行 (3ヵ月実績、百万円)。period は "2026.07-09"。
export interface QuarterFigures {
	period: string;
	sales?: number | null;
	operating?: number | null;
	ordinary?: number | null;
	net?: number | null;
	announced_at?: string | null;
}

// earnings の通期会社予想 (百万円)。period は決算期末 "2027.03"。
export interface FullYearForecastRow {
	forecast_period?: string | null;
	forecast_sales?: number | null;
	forecast_operating?: number | null;
	forecast_ordinary?: number | null;
	forecast_net?: number | null;
}

type PlKey = "sales" | "operating" | "ordinary" | "net";
const PL_KEYS: PlKey[] = ["sales", "operating", "ordinary", "net"];
type PlPct = Record<PlKey, number | null>;

export interface EarningsResultBlock {
	status: "fresh" | "stale" | "none";
	period: string | null; // 直近四半期 "2026.07-09"
	fiscal_quarter: number | null; // 通期予想の決算期末から数えた第何四半期 (4 = 本決算)
	announced_at: string | null;
	days_since: number | null; // 発表日から today までの営業日 (土日除く、同日=0)
	actual: PlPct | null; // その四半期の3ヵ月実績 (百万円)
	year_ago: PlPct | null; // 前年同期の3ヵ月実績 (百万円)
	yoy_pct: PlPct | null; // 前年同期比 (%)。前年同期が0以下・欠けは null
	qoq_pct: PlPct | null; // 前四半期比 (%)。同上
	forecast_period: string | null; // 進捗率の分母にした通期予想の決算期
	progress_pct: PlPct | null; // 期初からの累計 ÷ 通期会社予想 (%)。直近四半期が予想の期に属さなければ null
	// fresh のとき、発表日以降の株探記事で市場予想・コンセンサスに触れた文。無ければキーごと持たない。
	consensus_mentions?: ConsensusMention[];
}

// 決算が出てから fresh 扱いする営業日 (当日=0。寄りで大半が織り込まれるので2営業日ほど)。
const FRESH_DAYS = 2;

// from→to (いずれも YYYY-MM-DD) の間の営業日数 (土日を除く、同日=0)。祝日は非考慮の近似で、
// event-context.ts の営業日計算と揃える (窓判定なので祝日ズレは実用上問題ない)。
function businessDaysBetween(from: string, to: string): number {
	let count = 0;
	const cur = new Date(`${from}T00:00:00Z`);
	const end = new Date(`${to}T00:00:00Z`);
	while (cur < end) {
		cur.setUTCDate(cur.getUTCDate() + 1);
		const w = cur.getUTCDay();
		if (w !== 0 && w !== 6) count++;
	}
	return count;
}

const NONE_RESULT: EarningsResultBlock = {
	status: "none",
	period: null,
	fiscal_quarter: null,
	announced_at: null,
	days_since: null,
	actual: null,
	year_ago: null,
	yoy_pct: null,
	qoq_pct: null,
	forecast_period: null,
	progress_pct: null,
};

// "2026.07-09" → 開始月の通し月番号 (年*12 + 月-1)。形式外は null。
function quarterStartIdx(period: string): number | null {
	const m = period.match(/^(\d{4})\.(\d{2})-\d{2}$/);
	return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : null;
}

// 決算期末 "2027.03" → 期末月の通し月番号。
function fiscalEndIdx(period: string | null | undefined): number | null {
	const m = (period ?? "").match(/^(\d{4})\.(\d{2})$/);
	return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : null;
}

function plOf(q: QuarterFigures | undefined): PlPct | null {
	if (!q) return null;
	return Object.fromEntries(PL_KEYS.map((k) => [k, q[k] ?? null])) as PlPct;
}

// 赤字や0からの変化率は符号の意味が崩れるので、基準が正のときだけ出す。
function growthPct(from: number | null, to: number | null): number | null {
	if (from == null || to == null || from <= 0) return null;
	return floor1(((to - from) / from) * 100);
}

function pctOf(from: PlPct | null, to: PlPct): PlPct | null {
	if (!from) return null;
	return Object.fromEntries(
		PL_KEYS.map((k) => [k, growthPct(from[k], to[k])]),
	) as PlPct;
}

// 直近四半期が通期予想の期に属するとき、期初からの累計 ÷ 通期予想 (%)。
// 期中の四半期が1つでも欠けたら累計が過小になるので null。
function progressOf(
	byStart: Map<number, QuarterFigures>,
	latestStart: number,
	forecast: FullYearForecastRow | null,
	fyEnd: number | null,
): PlPct | null {
	if (!forecast || fyEnd === null) return null;
	const fyStart = fyEnd - 11;
	if (latestStart < fyStart || latestStart + 2 > fyEnd) return null;
	if ((latestStart - fyStart) % 3 !== 0) return null;
	const members: QuarterFigures[] = [];
	for (let s = fyStart; s <= latestStart; s += 3) {
		const q = byStart.get(s);
		if (!q) return null;
		members.push(q);
	}
	const denom: Record<PlKey, number | null | undefined> = {
		sales: forecast.forecast_sales,
		operating: forecast.forecast_operating,
		ordinary: forecast.forecast_ordinary,
		net: forecast.forecast_net,
	};
	return Object.fromEntries(
		PL_KEYS.map((k) => {
			const d = denom[k];
			if (d == null || d <= 0 || members.some((q) => q[k] == null))
				return [k, null];
			const cum = members.reduce((a, q) => a + (q[k] as number), 0);
			return [k, floor1((cum / d) * 100)];
		}),
	) as PlPct;
}

// quarters は earnings_quarters の行 (順不同)、forecast は earnings の通期会社予想。
export function buildEarningsResult(
	quarters: QuarterFigures[],
	forecast: FullYearForecastRow | null,
	today: string,
): EarningsResultBlock {
	const byStart = new Map<number, QuarterFigures>();
	for (const q of quarters) {
		const s = quarterStartIdx(q.period);
		if (s !== null) byStart.set(s, q);
	}
	if (byStart.size === 0) return NONE_RESULT;
	const latestStart = Math.max(...byStart.keys());
	const latest = byStart.get(latestStart) as QuarterFigures;
	if (!latest.announced_at) return NONE_RESULT;

	const daysSince = businessDaysBetween(latest.announced_at, today);
	const actual = plOf(latest) as PlPct;
	const yearAgo = plOf(byStart.get(latestStart - 12));
	const fyEnd = fiscalEndIdx(forecast?.forecast_period);
	// 期首月からの月数 (0..11)。決算期末の翌月が期首。
	const offset =
		fyEnd === null ? null : (((latestStart - fyEnd - 1) % 12) + 12) % 12;
	const fiscalQuarter =
		offset !== null && offset % 3 === 0 ? offset / 3 + 1 : null;
	const progress = progressOf(byStart, latestStart, forecast, fyEnd);

	return {
		status: daysSince <= FRESH_DAYS ? "fresh" : "stale",
		period: latest.period,
		fiscal_quarter: fiscalQuarter,
		announced_at: latest.announced_at,
		days_since: daysSince,
		actual,
		year_ago: yearAgo,
		yoy_pct: pctOf(yearAgo, actual),
		qoq_pct: pctOf(plOf(byStart.get(latestStart - 3)), actual),
		forecast_period: progress ? (forecast?.forecast_period ?? null) : null,
		progress_pct: progress,
	};
}

/** fresh な earnings_result に市場予想への言及を足す。fresh 以外か言及が無ければ block をそのまま返す。 */
export function withConsensusMentions(
	block: EarningsResultBlock,
	mentions: ConsensusMention[],
): EarningsResultBlock {
	if (block.status !== "fresh" || mentions.length === 0) return block;
	return { ...block, consensus_mentions: mentions };
}

// --- premarket: 鮮度判定 (age>20h で stale) ---------------------------------
// us_session は休場またぎ判定 (premarket.ts): fresh = 前夜の新しい NY /
// carried_over = 米国休場などで前営業日の東京セッションが既に消化した数字の持ち越し。
export interface PremarketRow extends MacroRow {
	fetched_at?: string | null;
	sox_change_pct?: number | null;
	nasdaq_change_pct?: number | null;
	dow_change_pct?: number | null;
	nikkei_futures_price?: number | null;
	nikkei_contract?: string | null;
	us_indexes_json?: string | null;
	[key: string]: unknown;
}

export function buildPremarket(
	row: PremarketRow | null | undefined,
	epochNow: number,
	today: string,
): Record<string, unknown> {
	if (!row?.fetched_at) return { status: "unavailable" };
	const ageH = Math.floor(
		(epochNow - new Date(row.fetched_at).getTime()) / 3600_000,
	);
	const usCloseJst = resolveUsCloseJstDate(
		parseUsIndexes(row.us_indexes_json),
		row.fetched_at,
	);
	return {
		status: ageH > 20 ? "stale" : "ok",
		age_hours: ageH,
		us_close_jst_date: usCloseJst,
		us_session: classifyUsSession(usCloseJst, today),
		sox_change_pct: row.sox_change_pct ?? null,
		nasdaq_change_pct: row.nasdaq_change_pct ?? null,
		dow_change_pct: row.dow_change_pct ?? null,
		nikkei_futures_price: row.nikkei_futures_price ?? null,
		nikkei_contract: row.nikkei_contract ?? null,
		...macroFields(row),
	};
}

// --- margin: WoW 増減 (rows は date DESC, [0]=最新週 [1]=前週) ---------------
export interface MarginRow {
	date: string;
	long_qty?: number | null;
	short_qty?: number | null;
	ratio?: number | null;
}

export interface MarginCost {
	long_cost: number | null;
	short_cost: number | null;
	long_lots: CostLot[] | null;
	short_lots: CostLot[] | null;
}

/**
 * 信用買い残・売り残の推定建値ロットと、その平均建値 (円、整数丸め) を返す。marginDesc は信用残 (date 降順)、
 * dailyDesc は日足 (date 降順)。建値の推定は margin-cost.ts の estimateCostLots。
 */
export function estimateMarginCost(
	marginDesc: MarginRow[],
	dailyDesc: DailyRow[],
): MarginCost {
	const marginAsc = [...marginDesc].reverse();
	const barsAsc = [...dailyDesc].reverse().map((b) => ({
		date: b.date,
		high: b.high,
		low: b.low,
		close: b.close,
		volume: b.volume ?? null,
	}));
	const side = (pick: (r: MarginRow) => number | null | undefined) => {
		const lots = estimateCostLots(
			marginAsc.map((r) => ({ date: r.date, qty: pick(r) ?? null })),
			barsAsc,
		);
		const cost = lots ? avgCost(lots) : null;
		return { lots, cost: cost == null ? null : Math.round(cost) };
	};
	const long = side((r) => r.long_qty);
	const short = side((r) => r.short_qty);
	return {
		long_cost: long.cost,
		short_cost: short.cost,
		long_lots: long.lots,
		short_lots: short.lots,
	};
}

function profitShare(
	lots: CostLot[] | null,
	side: "long" | "short",
	price: number | null,
): number | null {
	if (lots == null || price == null) return null;
	const pct = profitSharePct(lots, side, price);
	return pct == null ? null : Math.round(pct);
}

// jsf は日次の証金残 (jsf-balance.ts の buildJsfBalance)。週次の行が無くても jsf があれば ok で返す。
// cost を渡すと推定建値と、refPrice (現値) の建値からの乖離率、refPrice で含み益にある建玉の割合 (%、整数丸め) を足す。
export function buildMargin(
	rows: MarginRow[],
	jsf: Record<string, unknown> | null = null,
	cost: MarginCost | null = null,
	refPrice: number | null = null,
): Record<string, unknown> {
	if (!rows || rows.length < 1)
		return jsf ? { status: "ok", rows_n: 0, jsf } : { status: "unavailable" };
	const cur = rows[0];
	const prev = rows[1] ?? null;
	const wow = (
		c: number | null | undefined,
		p: number | null | undefined,
	): number | null => (prev && c != null && p != null ? floor1(c - p) : null);
	return {
		status: "ok",
		rows_n: rows.length,
		latest_date: cur.date,
		long_qty: cur.long_qty ?? null,
		short_qty: cur.short_qty ?? null,
		ratio: cur.ratio ?? null,
		long_chg: wow(cur.long_qty, prev?.long_qty),
		short_chg: wow(cur.short_qty, prev?.short_qty),
		prev_date: prev?.date ?? null,
		...(cost
			? {
					long_cost: cost.long_cost,
					long_cost_dev_pct: maDevPct(refPrice, cost.long_cost),
					long_profit_share_pct: profitShare(cost.long_lots, "long", refPrice),
					short_cost: cost.short_cost,
					short_cost_dev_pct: maDevPct(refPrice, cost.short_cost),
					short_profit_share_pct: profitShare(
						cost.short_lots,
						"short",
						refPrice,
					),
				}
			: {}),
		...(jsf ? { jsf } : {}),
	};
}

// --- forced: 強制決済フローのスコア (forced_liquidation 最新行) ---------------
// 「投げ/踏みが今日いつ出るか」を judge が読むための材料。direction=long(投げ)/short(踏み上げ)、
// stance=building(燃料+着火が揃い、これから出る)/exhausted(出尽くし)。fuel/fire/exhaust は 0..3。
// settle_warning_in_days は building のときだけ非 null (追証→強制決済の猶予営業日数)。
export interface ForcedRow {
	date: string;
	direction?: string | null;
	stance?: string | null;
	fuel?: number | null;
	fire?: number | null;
	exhaust?: number | null;
	settle_warning_in_days?: number | null;
	summary?: string | null;
}

export function buildForced(
	row: ForcedRow | null | undefined,
): Record<string, unknown> {
	if (!row || (row.stance ?? "none") === "none") return { status: "none" };
	return {
		status: "ok",
		date: row.date,
		direction: row.direction ?? null,
		stance: row.stance ?? null,
		fuel: row.fuel ?? null,
		fire: row.fire ?? null,
		exhaust: row.exhaust ?? null,
		settle_warning_in_days: row.settle_warning_in_days ?? null,
		summary: row.summary ?? null,
	};
}

// today (JST, YYYY-MM-DD) から n 営業日 (土日除く近似、祝日は非考慮) 前の日付。
function businessDaysBefore(today: string, n: number): string {
	const d = new Date(`${today}T00:00:00Z`);
	let left = n;
	while (left > 0) {
		d.setUTCDate(d.getUTCDate() - 1);
		const w = d.getUTCDay();
		if (w !== 0 && w !== 6) left--;
	}
	return d.toISOString().slice(0, 10);
}

// --- daily: indicators.ts を使い 20日レンジ/MA位置/RSI/ATR を組む -------------
// rows は date DESC (新しい順)。withMovingAverages で ma5/ma25 を付与してから指標を計算する。
// intraday を渡すと、ザラ場中で daily に当日行がまだ無い局面の「当日ベース vol_x」を併記する。
// today を渡すと鮮度を判定する: 最新足が2営業日前より古い (= eod 収集が2回以上落ちて確定足が
// 欠けている) 場合は status を stale にし、judge に古い MA/レンジ/ATR を最新値として読ませない。
// 正常時の最新足は前営業日 (ザラ場中) か当日 (引け後) なので、2営業日の猶予は祝日1日を吸収する
// (連休明けの初日だけ保守側に stale と誤判定しうるが、価格と文脈だけで判定は継続できる)。
export function buildDaily(
	rowsDesc: DailyRow[],
	intraday?: IntradayVol | null,
	today?: string | null,
): Record<string, unknown> {
	const n = rowsDesc?.length ?? 0;
	if (n < 5) return { status: "insufficient", rows_n: n };
	const latestDate = (rowsDesc[0]?.date as string | undefined) ?? null;
	if (today && latestDate && latestDate < businessDaysBefore(today, 2)) {
		return { status: "stale", rows_n: n, latest_date: latestDate };
	}
	// ma を付与した最新行を「現在地」とする。n と同数を要求して全行に ma を載せる。
	const withMa = withMovingAverages(
		rowsDesc as Record<string, unknown>[],
		n,
	) as DailyRow[];
	const cur = withMa[0];
	const ind = computeDailyIndicators(rowsDesc);
	if (!ind) return { status: "insufficient", rows_n: n };

	const close = (cur.close as number | null) ?? null;
	const ma5 = (cur.ma5 as number | null) ?? null;
	const ma25 = (cur.ma25 as number | null) ?? null;
	const maPosition =
		ma5 != null && ma25 != null && close != null && close > ma5 && close > ma25
			? "above"
			: ma5 != null &&
					ma25 != null &&
					close != null &&
					close < ma5 &&
					close < ma25
				? "below"
				: "between";

	// ザラ場中 (route が intraday を渡したとき) は当日ベース vol_x を併記する。
	// vol_x_20d 本体は前日確定足のままなので、判断側が intraday を優先して読む。
	const volXIntraday = intraday ? intradayVolX(intraday) : null;

	return {
		status: "ok",
		rows_n: n,
		// latest_date は daily の最新確定足の日付。ザラ場中は当日ではなく前営業日を指す。
		latest_date: cur.date,
		high: (cur.high as number | null) ?? null,
		low: (cur.low as number | null) ?? null,
		close,
		range_high_20d: ind.range_high_20d,
		range_low_20d: ind.range_low_20d,
		range_pct: ind.range_pct,
		ma5,
		ma25,
		ma_position: maPosition,
		ma25_dev_pct: maDevPct(close, ma25),
		ma5_dev_pct: maDevPct(close, ma5),
		vol_x_20d: ind.vol_x_20d,
		// ザラ場中のみ非 null。当日累積出来高を立会経過率でフル換算し 20日平均で割った倍率。
		// daily が当日未確定の局面で vol_x_20d (前日基準) の代わりに読む値。
		vol_x_20d_intraday: volXIntraday,
		rsi_14: ind.rsi_14,
		atr_pct: ind.atr_pct,
		atr_pct_baseline: ind.atr_pct_baseline,
		atr_vs_baseline: ind.atr_vs_baseline,
		vol_pctile_60d: ind.vol_pctile_60d,
		move_per_vol: ind.move_per_vol,
		obv_trend: ind.obv_trend,
		ad_trend: ind.ad_trend,
		cmf_20d: ind.cmf_20d,
		volume_quality: ind.volume_quality,
		momentum_state: ind.momentum_state,
	};
}

/**
 * status が ok の daily ブロックに、rows (日足、昇順・降順どちらでも可) から算出したボリンジャーバンドを
 * `bollinger` として足す。ok 以外のブロックはそのまま返す。state が insufficient なら
 * `{ state: "insufficient" }` だけを載せる。
 * buildDaily の短期窓ではバンド幅の分位 (120 本) が埋まらないので、rows には約1年分の日足を渡す。
 */
export function withBollinger(
	block: Record<string, unknown>,
	rows: DailyRow[],
): Record<string, unknown> {
	if (block.status !== "ok") return block;
	const bb = computeBollinger(rows);
	return {
		...block,
		bollinger: bb.state === "insufficient" ? { state: bb.state } : bb,
	};
}

/**
 * status が ok の daily ブロックに、buildVolumePace の結果を `volume_pace` として足す。
 * ok 以外のブロックと、pace が null のときはそのまま返す。
 */
export function withVolumePace(
	block: Record<string, unknown>,
	pace: VolumePace | null,
): Record<string, unknown> {
	if (block.status !== "ok" || pace === null) return block;
	return { ...block, volume_pace: pace };
}

// --- prices: トレンド素材 + 鮮度 (age>2h で closed) --------------------------
export interface PriceRow {
	slot?: string | null;
	change_pct?: number | null;
	volume?: number | null;
	quote_time?: string | null;
	[key: string]: unknown;
}

export function buildPrices(
	rows: PriceRow[],
	epochNow: number,
): Record<string, unknown> {
	if (!rows || rows.length === 0) return { status: "unavailable" };
	const head = rows[0];
	const fetchedAt = (head as { fetched_at?: string }).fetched_at;
	let quoteStatus: "live" | "closed" | "unavailable";
	let ageH = 0;
	if (fetchedAt) {
		ageH = Math.floor((epochNow - new Date(fetchedAt).getTime()) / 3600_000);
		quoteStatus = ageH > 2 ? "closed" : "live";
	} else {
		quoteStatus = "unavailable";
	}
	const latest = {
		slot: head.slot ?? null,
		price: (head.price as number | null | undefined) ?? null,
		change: (head.change as number | null | undefined) ?? null,
		change_pct: head.change_pct ?? null,
		volume: head.volume ?? null,
		quote_time: head.quote_time ?? null,
	};
	const out = {
		status: "ok",
		quote_status: quoteStatus,
		age_hours: ageH,
		latest,
	};
	if (quoteStatus !== "live") return out;
	// 場中は直近の推移 (rows は新しい順) を当日分だけ起点・高値・安値の前日比に要約する。
	const day = (r: PriceRow) => (r.quote_time ?? r.slot ?? "").slice(0, 10);
	const sameDay = rows.filter(
		(r) => day(r) === day(head) && r.change_pct != null,
	);
	if (sameDay.length < 2) return out;
	const pcts = sameDay.map((r) => r.change_pct as number);
	const first = sameDay[sameDay.length - 1];
	return {
		...out,
		trajectory: {
			from_quote_time: first.quote_time ?? null,
			from_change_pct: first.change_pct,
			high_change_pct: Math.max(...pcts),
			low_change_pct: Math.min(...pcts),
		},
	};
}

// --- valuation: 予想 PER / PBR / 利回り と、同一セクタのピアの予想 PER --------------
// fundamentals は日次スナップショット (date 降順)。per_range は保存済みスナップショットの範囲。
export interface ValuationSnapshot {
	date: string;
	per?: number | null;
	pbr?: number | null;
	dividend_yield?: number | null;
}

export function buildValuation(
	snapshots: ValuationSnapshot[],
	peers: { code: string; name: string; per: number | null }[],
): Record<string, unknown> {
	const withPer = snapshots.filter((s) => s.per != null);
	if (withPer.length === 0) return { status: "unavailable" };
	const cur = withPer[0];
	const pers = withPer.map((s) => s.per as number);
	return {
		status: "ok",
		date: cur.date,
		per: cur.per,
		pbr: cur.pbr ?? null,
		dividend_yield: cur.dividend_yield ?? null,
		per_range: {
			min: Math.min(...pers),
			max: Math.max(...pers),
			since: withPer[withPer.length - 1].date,
		},
		peers: peers.filter((p) => p.per != null),
	};
}

// --- revisions: 会社予想と業績予想の修正 --------------------------------------
// fundamentals の日次スナップショットを古い順に並べ、同じ予想期で「予想の発表日」か予想値が
// 変わった日を修正とみなす (EPS は 1% 未満の差を丸め誤差として無視する)。予想期が切り替わった日は
// 期初予想 (initial)、発表日だけが変わって値が同じなら据え置き (unchanged)。
export interface ForecastSnapshot {
	date: string;
	forecast_period?: string | null;
	forecast_eps?: number | null;
	forecast_sales?: number | null;
	forecast_ordinary?: number | null;
	forecast_net?: number | null;
	forecast_dividend?: number | null;
	forecast_announced_at?: string | null;
}

const EPS_NOISE_PCT = 1;
const REVISION_LOOKBACK_DAYS = 365;

function chgPct(
	from: number | null | undefined,
	to: number | null | undefined,
) {
	if (from == null || to == null || from === 0) return null;
	return floor1(((to - from) / Math.abs(from)) * 100);
}

export function buildRevisions(
	snapshotsDesc: ForecastSnapshot[],
	today: string,
): Record<string, unknown> {
	const asc = snapshotsDesc
		.filter((s) => s.forecast_period)
		.slice()
		.reverse();
	if (asc.length === 0) return { status: "unavailable" };
	const revisions: Record<string, unknown>[] = [];
	for (let i = 1; i < asc.length; i++) {
		const prev = asc[i - 1];
		const cur = asc[i];
		const date = cur.forecast_announced_at ?? cur.date;
		if (cur.forecast_period !== prev.forecast_period) {
			revisions.push({
				date,
				period: cur.forecast_period,
				kind: "initial",
				eps: cur.forecast_eps ?? null,
				ordinary: cur.forecast_ordinary ?? null,
			});
			continue;
		}
		const epsChg = chgPct(prev.forecast_eps, cur.forecast_eps);
		const ordChg = chgPct(prev.forecast_ordinary, cur.forecast_ordinary);
		const netChg = chgPct(prev.forecast_net, cur.forecast_net);
		const valueChanged =
			(epsChg != null && Math.abs(epsChg) >= EPS_NOISE_PCT) ||
			(ordChg != null && ordChg !== 0) ||
			(netChg != null && netChg !== 0);
		const announcedChanged =
			cur.forecast_announced_at != null &&
			prev.forecast_announced_at != null &&
			cur.forecast_announced_at !== prev.forecast_announced_at;
		if (!valueChanged && !announcedChanged) continue;
		const lead = ordChg ?? epsChg ?? netChg;
		revisions.push({
			date,
			period: cur.forecast_period,
			kind: !valueChanged
				? "unchanged"
				: lead != null && lead > 0
					? "up"
					: lead != null && lead < 0
						? "down"
						: "mixed",
			eps_from: prev.forecast_eps ?? null,
			eps_to: cur.forecast_eps ?? null,
			eps_chg_pct: epsChg,
			ordinary_chg_pct: ordChg,
			net_chg_pct: netChg,
		});
	}
	const since = new Date(`${today}T00:00:00Z`);
	since.setUTCDate(since.getUTCDate() - REVISION_LOOKBACK_DAYS);
	const sinceStr = since.toISOString().slice(0, 10);
	const latest = asc[asc.length - 1];
	return {
		status: "ok",
		period: latest.forecast_period,
		announced_at: latest.forecast_announced_at ?? null,
		// 売上高・経常益・最終益は億円、eps と dividend は円。
		forecast: {
			sales: latest.forecast_sales ?? null,
			ordinary: latest.forecast_ordinary ?? null,
			net: latest.forecast_net ?? null,
			eps: latest.forecast_eps ?? null,
			dividend: latest.forecast_dividend ?? null,
		},
		history_since: asc[0].date,
		revisions: revisions
			.filter((r) => (r.date as string) >= sinceStr)
			.reverse()
			.slice(0, 4),
	};
}

// --- compact: LLM に渡す前に中身の無いブロックを落とす ------------------------------
// judge-context が返すブロック。足すときは既存ブロックへの統合か、別ブロックの削除と引き換えにする。
const JUDGE_BLOCKS = [
	"ticker",
	"today",
	"market_phase",
	"market_brief",
	"event_context",
	"ticker_note",
	"context_body",
	"earnings",
	"earnings_result",
	"revisions",
	"valuation",
	"premarket",
	"sector",
	"daily",
	"trend",
	"relative",
	"event_reactions",
	"prices",
	"margin",
	"short_interest",
	"supply",
	"forced",
] as const;
export type JudgeBlock = (typeof JUDGE_BLOCKS)[number];
const MAX_JUDGE_BLOCKS = 22;

// 読むべき中身が無いことを示す status。
const EMPTY_STATUSES = new Set([
	"none",
	"unavailable",
	"insufficient",
	"stale",
	"unknown",
]);

function isEmptyBlock(v: unknown): boolean {
	if (v == null) return true;
	if (typeof v === "string") return v === "" || v.endsWith(": 特になし");
	if (typeof v !== "object" || Array.isArray(v)) return false;
	const status = (v as { status?: unknown }).status;
	return typeof status === "string" && EMPTY_STATUSES.has(status);
}

// null・空 status のブロックと、特になしの event_context を落とす。status を持たない入れ子
// (short_interest) は子ごとに落とし、子が全部落ちたら親も落とす。
export function compactJudgeContext(
	bundle: Record<JudgeBlock, unknown>,
): Partial<Record<JudgeBlock, unknown>> {
	const out: Partial<Record<JudgeBlock, unknown>> = {};
	for (const key of JUDGE_BLOCKS) {
		let v = bundle[key];
		if (
			v &&
			typeof v === "object" &&
			!Array.isArray(v) &&
			!("status" in v) &&
			Object.values(v).every((c) => c && typeof c === "object")
		) {
			const kept = Object.fromEntries(
				Object.entries(v).filter(([, c]) => !isEmptyBlock(c)),
			);
			v = Object.keys(kept).length > 0 ? kept : null;
		}
		if (!isEmptyBlock(v)) out[key] = v;
	}
	return out;
}

// in-source tests。
if (import.meta.vitest) {
	const { describe, it, expect } = import.meta.vitest;

	describe("compactJudgeContext", () => {
		const base = Object.fromEntries(
			JUDGE_BLOCKS.map((k) => [k, { status: "ok" }]),
		) as Record<JudgeBlock, unknown>;
		it("null・空 status・特になしを落とし、中身のあるブロックは残す", () => {
			const out = compactJudgeContext({
				...base,
				market_brief: null,
				event_context: "需給イベント(2026-06-20): 特になし",
				earnings: { status: "unknown", next_date: null },
				forced: { status: "none" },
				daily: { status: "stale", rows_n: 3 },
				relative: { status: "insufficient" },
				prices: { status: "ok", latest: {} },
			});
			for (const k of [
				"market_brief",
				"event_context",
				"earnings",
				"forced",
				"daily",
				"relative",
			])
				expect(out).not.toHaveProperty(k);
			expect(out.prices).toEqual({ status: "ok", latest: {} });
		});
		it("short_interest は子ごとに落とし、全部空なら親も落とす", () => {
			const partial = compactJudgeContext({
				...base,
				short_interest: {
					lending: { status: "unavailable" },
					positions: { status: "ok", holders: [] },
				},
			});
			expect(partial.short_interest).toEqual({
				positions: { status: "ok", holders: [] },
			});
			const empty = compactJudgeContext({
				...base,
				short_interest: {
					lending: { status: "unavailable" },
					positions: { status: "none" },
				},
			});
			expect(empty).not.toHaveProperty("short_interest");
		});
		it("文字列・数値のブロックはそのまま残す", () => {
			const out = compactJudgeContext({
				...base,
				ticker: "6857",
				context_body: "## 直近の重大トピック",
				event_context: "需給イベント(2026-06-20): 日本SQ週",
			});
			expect(out.ticker).toBe("6857");
			expect(out.event_context).toBe("需給イベント(2026-06-20): 日本SQ週");
		});
		it(`ブロックは ${MAX_JUDGE_BLOCKS} 個まで (足すなら統合するか別のものを外す)`, () => {
			expect(JUDGE_BLOCKS.length).toBeLessThanOrEqual(MAX_JUDGE_BLOCKS);
		});
	});

	describe("buildEarnings", () => {
		it("公表日なら estimated=false で暦日差を出す", () => {
			expect(buildEarnings("2026-06-30", false, "2026-06-20")).toEqual({
				status: "ok",
				next_date: "2026-06-30",
				estimated: false,
				days_to_earnings: 10,
			});
		});
		it("推定日は estimated=true", () => {
			expect(buildEarnings("2026-06-30", true, "2026-06-20")).toMatchObject({
				status: "ok",
				estimated: true,
			});
		});
		it("推定か公表か不明なら estimated=true に倒す", () => {
			expect(buildEarnings("2026-06-30", null, "2026-06-20").estimated).toBe(
				true,
			);
		});
		it("next_date 無しは unknown/null", () => {
			expect(buildEarnings(null, false, "2026-06-20")).toEqual({
				status: "unknown",
				next_date: null,
				estimated: null,
				days_to_earnings: null,
			});
		});
	});

	describe("buildEarningsResult", () => {
		// 3月決算。FY2026.03 の4四半期と FY2027.03 の上期2四半期 (百万円)。
		const q = (
			period: string,
			sales: number,
			ordinary: number,
			announced_at: string,
		): QuarterFigures => ({
			period,
			sales,
			operating: ordinary,
			ordinary,
			net: ordinary / 2,
			announced_at,
		});
		const fy26 = [
			q("2025.04-06", 200, 80, "2025-07-29"),
			q("2025.07-09", 250, 100, "2025-10-29"),
			q("2025.10-12", 300, 120, "2026-01-28"),
			q("2026.01-03", 350, 140, "2026-04-27"),
		];
		const fy27 = [
			q("2026.04-06", 400, 160, "2026-07-28"),
			q("2026.07-09", 500, 200, "2026-10-28"),
		];
		const forecast27: FullYearForecastRow = {
			forecast_period: "2027.03",
			forecast_sales: 2000,
			forecast_operating: 900,
			forecast_ordinary: 900,
			forecast_net: 450,
		};

		it("四半期決算直後: 前年同期比・前四半期比・累計進捗率を出し、beat/miss は持たない", () => {
			// 10-28(水) 発表 → 10-29(木) today = 1営業日。
			const out = buildEarningsResult(
				[...fy26, ...fy27],
				forecast27,
				"2026-10-29",
			);
			expect(out).toMatchObject({
				status: "fresh",
				period: "2026.07-09",
				fiscal_quarter: 2,
				announced_at: "2026-10-28",
				days_since: 1,
				forecast_period: "2027.03",
			});
			expect(out.yoy_pct?.sales).toBe(100); // 500 / 250
			expect(out.qoq_pct?.sales).toBe(25); // 500 / 400
			expect(out.year_ago?.sales).toBe(250);
			expect(out.progress_pct?.sales).toBe(45); // (400+500) / 2000
			expect(out.progress_pct?.ordinary).toBe(40); // (160+200) / 900
			expect(out).not.toHaveProperty("verdict");
		});
		it("本決算直後: 新年度予想と比べず進捗率は null、第4四半期の前年同期比は出す", () => {
			// 04-27(月) 発表、予想行は既に新年度 2027.03。
			const out = buildEarningsResult(
				[q("2025.01-03", 175, 70, "2025-04-28"), ...fy26],
				forecast27,
				"2026-04-28",
			);
			expect(out).toMatchObject({
				status: "fresh",
				period: "2026.01-03",
				fiscal_quarter: 4,
				days_since: 1,
				forecast_period: null,
				progress_pct: null,
			});
			expect(out.yoy_pct?.sales).toBe(100); // 350 / 175
			expect(out.qoq_pct?.ordinary).toBe(16.6); // 140 / 120 floor1
		});
		it("期中の四半期が欠けたら進捗率は null", () => {
			const out = buildEarningsResult([fy27[1]], forecast27, "2026-10-29");
			expect(out.progress_pct).toBeNull();
			expect(out.yoy_pct).toBeNull();
		});
		it("前年同期が赤字・0 の項目は比率を出さない", () => {
			const out = buildEarningsResult(
				[{ ...fy26[1], ordinary: -50, net: 0 }, fy27[0], fy27[1]],
				forecast27,
				"2026-10-29",
			);
			expect(out.yoy_pct).toMatchObject({
				sales: 100,
				ordinary: null,
				net: null,
			});
			expect(out.year_ago?.ordinary).toBe(-50);
		});
		it("発表から FRESH_DAYS 営業日超は stale、土日は数えない", () => {
			// 10-23(金) 発表 → 10-26(月) = 1営業日で fresh、10-30(金) = 5営業日で stale。
			const rows = [{ ...fy27[1], announced_at: "2026-10-23" }];
			expect(buildEarningsResult(rows, null, "2026-10-26")).toMatchObject({
				status: "fresh",
				days_since: 1,
				fiscal_quarter: null,
				progress_pct: null,
			});
			expect(buildEarningsResult(rows, null, "2026-10-30")).toMatchObject({
				status: "stale",
				days_since: 5,
			});
		});
		it("四半期実績なし / 直近の発表日なしは none", () => {
			expect(buildEarningsResult([], forecast27, "2026-10-29").status).toBe(
				"none",
			);
			expect(
				buildEarningsResult(
					[{ ...fy27[1], announced_at: null }],
					forecast27,
					"2026-10-29",
				).status,
			).toBe("none");
		});
	});

	describe("withConsensusMentions", () => {
		const mention = {
			date: "2026-10-28",
			text: "営業利益は市場予想を上回った。",
			url: "https://kabutan.jp/news/marketnews/?b=n1",
		};
		const fresh: EarningsResultBlock = {
			...NONE_RESULT,
			status: "fresh",
			period: "2026.07-09",
			announced_at: "2026-10-28",
			days_since: 1,
		};
		it("fresh なら consensus_mentions を足す", () => {
			expect(withConsensusMentions(fresh, [mention])).toEqual({
				...fresh,
				consensus_mentions: [mention],
			});
		});
		it("言及なし・fresh 以外はキーを持たない", () => {
			expect(withConsensusMentions(fresh, [])).not.toHaveProperty(
				"consensus_mentions",
			);
			expect(
				withConsensusMentions({ ...fresh, status: "stale" }, [mention]),
			).not.toHaveProperty("consensus_mentions");
		});
	});

	describe("buildValuation", () => {
		it("最新の PER と保存範囲・ピア", () => {
			const out = buildValuation(
				[
					{ date: "2026-11-11", per: 30.6, pbr: 12.1, dividend_yield: 0.2 },
					{ date: "2026-10-09", per: 45.5 },
					{ date: "2026-06-01", per: null },
				],
				[
					{ code: "6920", name: "レーザーテック", per: 25 },
					{ code: "6976", name: "太陽誘電", per: null },
				],
			);
			expect(out).toEqual({
				status: "ok",
				date: "2026-11-11",
				per: 30.6,
				pbr: 12.1,
				dividend_yield: 0.2,
				per_range: { min: 30.6, max: 45.5, since: "2026-10-09" },
				peers: [{ code: "6920", name: "レーザーテック", per: 25 }],
			});
		});
		it("PER が無ければ unavailable", () => {
			expect(buildValuation([], [])).toEqual({ status: "unavailable" });
		});
	});

	describe("buildRevisions", () => {
		// date 降順で渡す。
		const snaps: ForecastSnapshot[] = [
			{
				date: "2026-10-29",
				forecast_period: "2027.03",
				forecast_eps: 1026,
				forecast_ordinary: 10215,
				forecast_announced_at: "2026-10-28",
			},
			{
				date: "2026-10-28",
				forecast_period: "2027.03",
				forecast_eps: 1027,
				forecast_ordinary: 10215,
				forecast_announced_at: "2026-10-28",
			},
			{
				date: "2026-10-26",
				forecast_period: "2027.03",
				forecast_eps: 914.2,
				forecast_ordinary: 9100,
				forecast_announced_at: "2026-07-28",
			},
			{
				date: "2026-07-29",
				forecast_period: "2027.03",
				forecast_eps: 914.2,
				forecast_ordinary: 9100,
				forecast_announced_at: "2026-07-28",
			},
			{
				date: "2026-07-27",
				forecast_period: "2027.03",
				forecast_eps: 914.2,
				forecast_ordinary: 9100,
				forecast_announced_at: "2026-04-27",
			},
			{
				date: "2026-04-24",
				forecast_period: "2026.03",
				forecast_eps: 500,
				forecast_announced_at: "2026-01-28",
			},
		];
		it("上方修正・据え置き・期初予想を拾い、EPS の丸め差は無視する", () => {
			const out = buildRevisions(snaps, "2026-11-11");
			expect(out.period).toBe("2027.03");
			expect(out.announced_at).toBe("2026-10-28");
			expect(out.revisions).toEqual([
				{
					date: "2026-10-28",
					period: "2027.03",
					kind: "up",
					eps_from: 914.2,
					eps_to: 1027,
					eps_chg_pct: 12.3,
					ordinary_chg_pct: 12.2,
					net_chg_pct: null,
				},
				{
					date: "2026-07-28",
					period: "2027.03",
					kind: "unchanged",
					eps_from: 914.2,
					eps_to: 914.2,
					eps_chg_pct: 0,
					ordinary_chg_pct: 0,
					net_chg_pct: null,
				},
				{
					date: "2026-04-27",
					period: "2027.03",
					kind: "initial",
					eps: 914.2,
					ordinary: 9100,
				},
			]);
		});
		it("予想期が無ければ unavailable", () => {
			expect(buildRevisions([{ date: "2026-11-11" }], "2026-11-11")).toEqual({
				status: "unavailable",
			});
		});
	});

	describe("buildPremarket", () => {
		// 2026-06-20 は土曜だが、鮮度計算は epoch 差のみなので曜日は無関係。
		const now = Date.parse("2026-06-20T00:00:00Z");
		const today = "2026-06-20";
		it("1時間前は ok、値を載せる (jst_time なしは us_session unknown)", () => {
			const out = buildPremarket(
				{
					fetched_at: new Date(now - 3600_000).toISOString(),
					sox_change_pct: 1.2,
					vix_price: 18.6,
					usdjpy_change: 0.38,
				},
				now,
				today,
			);
			expect(out.status).toBe("ok");
			expect(out.sox_change_pct).toBe(1.2);
			expect(out.vix_price).toBe(18.6);
			expect(out.usdjpy_change).toBe(0.38);
			expect(out.us10y_yield).toBeNull();
			expect(out.us_close_jst_date).toBeNull();
			expect(out.us_session).toBe("unknown");
		});
		it("24時間前は stale (>20h)", () => {
			const out = buildPremarket(
				{ fetched_at: new Date(now - 24 * 3600_000).toISOString() },
				now,
				today,
			);
			expect(out.status).toBe("stale");
		});
		it("米国休場明け (クローズが前営業日以前) は carried_over", () => {
			// 月曜 7/6 朝: jst_time 3日 (金曜早朝) = 金曜の東京セッションが消化済み。
			const monday = Date.parse("2026-07-05T23:30:00Z"); // JST 7/6 08:30
			const out = buildPremarket(
				{
					fetched_at: new Date(monday).toISOString(),
					sox_change_pct: -5.4,
					us_indexes_json: '[{"key":"sox","jst_time":"03日 06:16"}]',
				},
				monday,
				"2026-07-06",
			);
			expect(out.us_close_jst_date).toBe("2026-07-03");
			expect(out.us_session).toBe("carried_over");
		});
		it("通常の週末明け (金曜クローズ = JST 土曜早朝) は fresh", () => {
			const monday = Date.parse("2026-06-28T23:30:00Z"); // JST 6/29(月) 08:30
			const out = buildPremarket(
				{
					fetched_at: new Date(monday).toISOString(),
					us_indexes_json: '[{"key":"sox","jst_time":"27日 06:16"}]',
				},
				monday,
				"2026-06-29",
			);
			expect(out.us_close_jst_date).toBe("2026-06-27");
			expect(out.us_session).toBe("fresh");
		});
		it("行なしは unavailable", () => {
			expect(buildPremarket(null, now, today)).toEqual({
				status: "unavailable",
			});
		});
	});

	describe("buildMargin", () => {
		it("2週分で WoW を出す (floor1)", () => {
			const out = buildMargin([
				{ date: "2026-06-19", long_qty: 150.0, short_qty: 40.0, ratio: 3.75 },
				{ date: "2026-06-12", long_qty: 100.0, short_qty: 50.0, ratio: 2.0 },
			]);
			expect(out.status).toBe("ok");
			expect(out.long_chg).toBe(50);
			expect(out.short_chg).toBe(-10);
			expect(out.prev_date).toBe("2026-06-12");
		});
		it("1週分は WoW null", () => {
			const out = buildMargin([
				{ date: "2026-06-19", long_qty: 150.0, short_qty: 40.0, ratio: 3.75 },
			]);
			expect(out.status).toBe("ok");
			expect(out.long_chg).toBeNull();
			expect(out.prev_date).toBeNull();
		});
		it("行なしは unavailable", () => {
			expect(buildMargin([])).toEqual({ status: "unavailable" });
		});
		it("証金残は jsf に載り、週次が無くても ok で返す", () => {
			const jsf = { date: "2026-11-25", loan_qty: 446700, loan_chg: 23100 };
			expect(
				buildMargin(
					[
						{
							date: "2026-11-20",
							long_qty: 3892.5,
							short_qty: 1426.6,
							ratio: 2.73,
						},
					],
					jsf,
				).jsf,
			).toEqual(jsf);
			expect(buildMargin([], jsf)).toEqual({ status: "ok", rows_n: 0, jsf });
		});
		it("cost を渡すと推定建値と現値の乖離率、含み益の建玉割合を足す", () => {
			const out = buildMargin(
				[{ date: "2026-06-19", long_qty: 150, short_qty: 40, ratio: 3.75 }],
				null,
				{
					long_cost: 1000,
					short_cost: null,
					long_lots: [
						{ cost: 800, qty: 50 },
						{ cost: 1100, qty: 100 },
					],
					short_lots: null,
				},
				900,
			);
			expect(out.long_cost).toBe(1000);
			expect(out.long_cost_dev_pct).toBe(-10);
			expect(out.long_profit_share_pct).toBe(33);
			expect(out.short_cost).toBeNull();
			expect(out.short_cost_dev_pct).toBeNull();
			expect(out.short_profit_share_pct).toBeNull();
		});
	});

	describe("estimateMarginCost", () => {
		const bar = (date: string, close: number): DailyRow => ({
			date,
			high: close,
			low: close,
			close,
			volume: 100,
		});
		it("買い残・売り残それぞれの平均建値を整数で返す", () => {
			const out = estimateMarginCost(
				[
					{ date: "2026-01-16", long_qty: 150, short_qty: 40 },
					{ date: "2026-01-09", long_qty: 100, short_qty: 40 },
				],
				[bar("2026-01-15", 1300), bar("2026-01-09", 1000)],
			);
			// 買い: 100@1000 + 50@1300 → 1100。売り: 増減なしで 40@1000
			expect(out).toEqual({
				long_cost: 1100,
				short_cost: 1000,
				long_lots: [
					{ cost: 1000, qty: 100 },
					{ cost: 1300, qty: 50 },
				],
				short_lots: [{ cost: 1000, qty: 40 }],
			});
		});
		it("初回集計日以前の日足が無ければ null", () => {
			expect(
				estimateMarginCost(
					[{ date: "2026-01-09", long_qty: 100, short_qty: 40 }],
					[bar("2026-01-15", 1000)],
				),
			).toEqual({
				long_cost: null,
				short_cost: null,
				long_lots: null,
				short_lots: null,
			});
		});
	});

	describe("buildForced", () => {
		it("stance!=none はスコアを通す", () => {
			const out = buildForced({
				date: "2026-06-29",
				direction: "long",
				stance: "building",
				fuel: 3,
				fire: 3,
				exhaust: 0,
				settle_warning_in_days: 2,
				summary: "🔻投げ警戒 285A [fuel3/fire3/exhaust0]",
			});
			expect(out.status).toBe("ok");
			expect(out.direction).toBe("long");
			expect(out.stance).toBe("building");
			expect(out.settle_warning_in_days).toBe(2);
		});
		it("stance=none は none に潰す", () => {
			expect(buildForced({ date: "2026-06-29", stance: "none" })).toEqual({
				status: "none",
			});
		});
		it("行なしは none", () => {
			expect(buildForced(null)).toEqual({ status: "none" });
		});
	});

	describe("buildDaily", () => {
		// ma は生 daily 行には無く withMovingAverages が付与する (本番 /latest と同じ)。
		// bats は ma 列を注入していたが、Worker 化後は ma を内部計算するのでこのテストもそれに合わせる。
		// 新しい順 (DESC) の系列を close 配列から作る (i=0 が最古)。high/low は close±spread。
		const desc = (
			closes: number[],
			opts: { spread?: number; volume?: number[] } = {},
		): DailyRow[] => {
			const spread = opts.spread ?? 1;
			const asc = closes.map((c, i) => ({
				date: `2026-06-${String(i + 1).padStart(2, "0")}`,
				high: c + spread,
				low: c - spread,
				close: c,
				volume: opts.volume ? opts.volume[i] : 1000,
			}));
			return asc.reverse();
		};

		it("5本未満は insufficient", () => {
			const out = buildDaily(desc([100]));
			expect(out.status).toBe("insufficient");
			expect(out.rows_n).toBe(1);
		});
		it("高値圏 (単調上昇) は range_pct≧80 / ma above", () => {
			// ma_position は ma25 が要る = 25本以上。単調上昇 → close は ma5/ma25 より上 → above。
			const out = buildDaily(
				desc(Array.from({ length: 30 }, (_, i) => 10 + i)),
			);
			expect(out.status).toBe("ok");
			expect(out.range_pct as number).toBeGreaterThanOrEqual(80);
			expect(out.ma_position).toBe("above");
			expect(out.high).toBe(40);
			expect(out.low).toBe(38);
		});
		it("安値圏 (単調下降) は range_pct≦20 / ma below", () => {
			const out = buildDaily(
				desc(Array.from({ length: 30 }, (_, i) => 40 - i)),
			);
			expect(out.range_pct as number).toBeLessThanOrEqual(20);
			expect(out.ma_position).toBe("below");
		});
		it("出来高倍率: 最新が平均の約2倍 → 1.9", () => {
			const vols = [...Array(19).fill(1000), 2000];
			const closes = Array.from({ length: 20 }, (_, i) => 10 + i);
			const out = buildDaily(desc(closes, { volume: vols }));
			// indicators.ts の vol_x_20d テストと同じ: (19*1000+2000)/20=1050, 2000/1050=1.9
			expect(out.vol_x_20d).toBe(1.9);
		});
		it("intraday 未指定なら vol_x_20d_intraday は null", () => {
			const out = buildDaily(
				desc(Array.from({ length: 20 }, (_, i) => 10 + i)),
			);
			expect(out.vol_x_20d_intraday).toBeNull();
		});
		it("intraday: 累積出来高をフル換算して 20日平均で割る", () => {
			const closes = Array.from({ length: 20 }, (_, i) => 10 + i);
			// 全日 volume=1000 → avgVol20d=1000。経過率0.5で当日累積600 → フル換算1200 → 1200/1000=1.2。
			const out = buildDaily(desc(closes, { volume: Array(20).fill(1000) }), {
				cumVolume: 600,
				elapsedFrac: 0.5,
				avgVol20d: 1000,
			});
			expect(out.vol_x_20d_intraday).toBe(1.2);
		});
		it("intraday: 経過率が閾値未満 (寄り直後) は null", () => {
			const closes = Array.from({ length: 20 }, (_, i) => 10 + i);
			const out = buildDaily(desc(closes, { volume: Array(20).fill(1000) }), {
				cumVolume: 50,
				elapsedFrac: 0.05, // < MIN_ELAPSED_FRAC
				avgVol20d: 1000,
			});
			expect(out.vol_x_20d_intraday).toBeNull();
		});
		it("intraday: 累積出来高 null なら vol_x_20d_intraday も null", () => {
			const closes = Array.from({ length: 20 }, (_, i) => 10 + i);
			const out = buildDaily(desc(closes, { volume: Array(20).fill(1000) }), {
				cumVolume: null,
				elapsedFrac: 0.8,
				avgVol20d: 1000,
			});
			expect(out.vol_x_20d_intraday).toBeNull();
		});
		it("15本未満は rsi/atr が null", () => {
			const out = buildDaily(
				desc(Array.from({ length: 14 }, (_, i) => 10 + i)),
			);
			expect(out.rsi_14).toBeNull();
			expect(out.atr_pct).toBeNull();
		});
		it("最新足が2営業日前より古ければ stale (収集が落ちて確定足が欠けた状態)", () => {
			// desc(30本) の最新足は 2026-06-30 (火)。today=07-03(金) の2営業日前は 07-01 →
			// 06-30 < 07-01 で stale。指標は返さない。
			const rows = desc(Array.from({ length: 30 }, (_, i) => 10 + i));
			const out = buildDaily(rows, null, "2026-07-03");
			expect(out).toEqual({
				status: "stale",
				rows_n: 30,
				latest_date: "2026-06-30",
			});
		});
		it("最新足が前営業日なら ok (ザラ場中の正常形)", () => {
			const rows = desc(Array.from({ length: 30 }, (_, i) => 10 + i));
			expect(buildDaily(rows, null, "2026-07-01").status).toBe("ok");
		});
		it("土日はギャップに数えない (金曜足 + 月曜 today は ok)", () => {
			// desc(26本) の最新足は 2026-06-26 (金)。today=06-29(月) の2営業日前は 06-25(木)。
			const rows = desc(Array.from({ length: 26 }, (_, i) => 10 + i));
			expect(buildDaily(rows, null, "2026-06-29").status).toBe("ok");
		});
		it("today 未指定なら鮮度判定しない (後方互換)", () => {
			const rows = desc(Array.from({ length: 30 }, (_, i) => 10 + i));
			expect(buildDaily(rows).status).toBe("ok");
		});
	});

	describe("withBollinger", () => {
		const rowsOf = (closes: number[]): DailyRow[] =>
			closes
				.map((c, i) => ({
					date: `d${String(i).padStart(4, "0")}`,
					high: c + 1,
					low: c - 1,
					close: c,
				}))
				.reverse();
		const calm = [
			...Array.from({ length: 100 }, (_, i) => 100 + 8 * Math.sin(i / 3)),
			...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 100 : 100.5)),
		];

		it("ok の daily に computeBollinger の結果をそのまま載せる", () => {
			const rows = rowsOf(calm);
			const out = withBollinger({ status: "ok", rows_n: 70 }, rows);
			expect(out.status).toBe("ok");
			expect(out.rows_n).toBe(70);
			expect(out.bollinger).toEqual(computeBollinger(rows));
			expect((out.bollinger as { state: string }).state).toBe("squeeze");
		});

		it("state が insufficient なら state だけを載せる", () => {
			const out = withBollinger(
				{ status: "ok" },
				rowsOf(Array.from({ length: 30 }, (_, i) => 100 + i)),
			);
			expect(out.bollinger).toEqual({ state: "insufficient" });
		});

		it("ok 以外の daily には足さない", () => {
			const stale = {
				status: "stale",
				rows_n: 30,
				latest_date: "2026-06-30",
			};
			expect(withBollinger(stale, rowsOf(calm))).toEqual(stale);
		});
	});

	describe("withVolumePace", () => {
		const pace: VolumePace = {
			status: "ok",
			avg_volume: 1_000_000,
			basis_days: 20,
			basis_from: "2026-10-30",
			basis_to: "2026-11-30",
			excluded: [{ date: "2026-11-13", reason: "sq" }],
			profile: "flat",
			profile_days: 0,
			bands: [],
			current_band: { from: "10:00", to: "11:00" },
			per_sec_now: 30,
			pace_x: 1.2,
			per_sec_today: 36,
		};

		it("ok の daily に volume_pace をそのまま載せる", () => {
			const out = withVolumePace({ status: "ok", rows_n: 70 }, pace);
			expect(out).toEqual({ status: "ok", rows_n: 70, volume_pace: pace });
		});

		it("insufficient の pace もそのまま載せる", () => {
			const insufficient: VolumePace = {
				...pace,
				status: "insufficient",
				avg_volume: null,
				profile: null,
				per_sec_now: null,
				pace_x: null,
				per_sec_today: null,
			};
			expect(withVolumePace({ status: "ok" }, insufficient).volume_pace).toBe(
				insufficient,
			);
		});

		it("ok 以外の daily と pace が null のときは足さない", () => {
			const stale = { status: "stale", rows_n: 30, latest_date: "2026-06-30" };
			expect(withVolumePace(stale, pace)).toEqual(stale);
			const ok = { status: "ok", rows_n: 70 };
			expect(withVolumePace(ok, null)).toEqual(ok);
		});
	});

	describe("buildPrices", () => {
		const now = Date.parse("2026-06-20T05:00:00Z");
		it("3時間前は closed", () => {
			const out = buildPrices(
				[
					{
						slot: "regular",
						change_pct: 1.2,
						volume: 100,
						quote_time: "t",
						fetched_at: new Date(now - 3 * 3600_000).toISOString(),
					},
				],
				now,
			);
			expect(out.quote_status).toBe("closed");
			expect(out.status).toBe("ok");
		});
		it("closed は最新値だけで pts_price を含めない", () => {
			const out = buildPrices(
				[
					{
						slot: "2026-06-19T15:30",
						price: 1000,
						change_pct: 1.2,
						volume: 100,
						quote_time: "2026-06-19T15:30+09:00",
						pts_price: 999,
						fetched_at: new Date(now - 3 * 3600_000).toISOString(),
					},
				],
				now,
			);
			expect(out).toEqual({
				status: "ok",
				quote_status: "closed",
				age_hours: 3,
				latest: {
					slot: "2026-06-19T15:30",
					price: 1000,
					change: null,
					change_pct: 1.2,
					volume: 100,
					quote_time: "2026-06-19T15:30+09:00",
				},
			});
		});
		it("live は当日分の推移を起点・高値・安値に要約する", () => {
			const at = (t: string, pct: number) => ({
				slot: `2026-06-20T${t}`,
				change_pct: pct,
				volume: 100,
				quote_time: `2026-06-20T${t}+09:00`,
				fetched_at: new Date(now - 3600_000).toISOString(),
			});
			const out = buildPrices(
				[
					at("13:10", 1.5),
					at("13:05", 2.4),
					at("13:00", -0.3),
					{ ...at("12:55", 0.8), quote_time: "2026-06-19T15:30+09:00" },
				],
				now,
			);
			expect(out.quote_status).toBe("live");
			expect(out.trajectory).toEqual({
				from_quote_time: "2026-06-20T13:00+09:00",
				from_change_pct: -0.3,
				high_change_pct: 2.4,
				low_change_pct: -0.3,
			});
		});
		it("行なしは unavailable", () => {
			expect(buildPrices([], now)).toEqual({ status: "unavailable" });
		});
	});
}
