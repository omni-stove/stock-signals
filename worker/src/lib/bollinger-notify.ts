// 引け後 (eod cron) に監視銘柄のボリンジャーバンドの状態と翌営業日のシナリオを算出し、
// squeeze の銘柄と、前日から expanding・walking に変わった銘柄だけを Slack に 1 通で知らせる。
// LLM を通さず、ticker-brief などのワークフローも起動しない (値動きだけでブリーフを起動しないため)。

import { and, asc, gte, inArray, lte } from "drizzle-orm";
import {
	type BollingerBands,
	type BollingerScenarioCase,
	type BollingerState,
	computeBollinger,
} from "./bollinger";
import { db } from "./db";
import type { Env } from "./env";
import type { DailyRow } from "./indicators";
import { daily } from "./schema";
import { notifyBollinger } from "./slack";
import { WATCHLIST, WATCHLIST_NAMES } from "./timeseries";
import { addDays, jstDate } from "./utils";

// 当日の分位 (120 本ぶんのバンド幅 = 139 本) と、前日の状態 (1 本少ない系列) を出すのに要る本数。
const ROWS_PER_TICKER = 140;
// 140 営業日を祝日・年末年始込みで覆う暦日数。
const LOOKBACK_DAYS = 240;

const STATE_LABEL: Record<BollingerState, string> = {
	squeeze: "スクイーズ",
	expanding: "拡大",
	contracting: "収縮",
	walking_upper: "上限ウォーク",
	walking_lower: "下限ウォーク",
	normal: "通常",
	insufficient: "判定不能",
};

const CASE_LABEL: Record<BollingerScenarioCase, string> = {
	upper: "現上限",
	plus_atr: "+1ATR",
	flat: "据え置き",
	minus_atr: "-1ATR",
	lower: "現下限",
};

const ONSET_STATES: BollingerState[] = [
	"expanding",
	"walking_upper",
	"walking_lower",
];

interface BollingerAlert {
	ticker: string;
	prevState: BollingerState;
	bands: BollingerBands;
}

/** squeeze は毎日、expanding・walking は前日と状態が違う日だけ通知対象にする。 */
function isAlert(prev: BollingerState, cur: BollingerState): boolean {
	if (cur === "squeeze") return true;
	return ONSET_STATES.includes(cur) && prev !== cur;
}

/**
 * 銘柄ごとの日足 (昇順) から通知対象を選ぶ。最新足が today でない銘柄 (休場日・日足の取得漏れ) は
 * 前営業日の判定を繰り返さないよう除く。返す順は rowsByTicker の挿入順。
 */
function selectBollingerAlerts(
	rowsByTicker: Map<string, DailyRow[]>,
	today: string,
): BollingerAlert[] {
	const out: BollingerAlert[] = [];
	for (const [ticker, rows] of rowsByTicker) {
		if (rows.length === 0 || rows[rows.length - 1].date !== today) continue;
		const bands = computeBollinger(rows);
		const prevState = computeBollinger(rows.slice(0, -1)).state;
		if (isAlert(prevState, bands.state))
			out.push({ ticker, prevState, bands });
	}
	return out;
}

function price(n: number | null): string {
	return n == null
		? "—"
		: n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function signedPct(n: number): string {
	return `${n > 0 ? "+" : ""}${n.toFixed(1)}%`;
}

function alertLines(a: BollingerAlert): string[] {
	const b = a.bands;
	const name = WATCHLIST_NAMES[a.ticker] ?? a.ticker;
	const lines = [
		`*${name} (${a.ticker})* ${STATE_LABEL[b.state]} (前日: ${STATE_LABEL[a.prevState]})`,
		`バンド幅 ${price(b.width_pct)}% (分位 ${b.width_pctile ?? "—"}) 上限 ${price(b.upper)} / 中心 ${price(b.middle)} / 下限 ${price(b.lower)}`,
		"翌営業日の終値ごとのバンド:",
	];
	for (const s of b.scenarios) {
		lines.push(
			`  ${CASE_LABEL[s.case]} ${price(s.close)} → 上限 ${price(s.upper)} / 下限 ${price(s.lower)} (幅 ${signedPct(s.width_chg_pct)})`,
		);
	}
	lines.push(
		`拡大に転じる終値: ${price(b.expand_above)} 超 / ${price(b.expand_below)} 未満`,
	);
	return lines;
}

/** 通知対象から Slack の本文を組む。対象が無ければ null (投稿しない)。 */
function formatBollingerAlerts(
	today: string,
	alerts: BollingerAlert[],
): string | null {
	if (alerts.length === 0) return null;
	const blocks = alerts.map((a) => alertLines(a).join("\n"));
	return [
		`📏 ボリバン (${today}) ${alerts.length}銘柄 ※20日・±2σ・終値基準、分位は直近120本のバンド幅のうち今より狭い本の割合`,
		...blocks,
	].join("\n\n");
}

// 監視銘柄の直近の日足を 1 クエリで読み、銘柄ごとに末尾 ROWS_PER_TICKER 本 (昇順) に絞る。
async function readDailyRows(
	env: Pick<Env, "DB">,
	today: string,
): Promise<Map<string, DailyRow[]>> {
	const rows = await db(env.DB)
		.select({
			ticker: daily.ticker,
			date: daily.date,
			high: daily.high,
			low: daily.low,
			close: daily.close,
		})
		.from(daily)
		.where(
			and(
				inArray(daily.ticker, WATCHLIST),
				gte(daily.date, addDays(today, -LOOKBACK_DAYS)),
				lte(daily.date, today),
			),
		)
		.orderBy(asc(daily.ticker), asc(daily.date))
		.all();
	const byTicker = new Map<string, DailyRow[]>(
		WATCHLIST.map((code) => [code, []]),
	);
	for (const { ticker, ...row } of rows) byTicker.get(ticker)?.push(row);
	for (const [code, list] of byTicker)
		byTicker.set(code, list.slice(-ROWS_PER_TICKER));
	return byTicker;
}

/**
 * eod cron の日足収集の後に呼ぶ。scheduledTime の JST 日付を当日とし、通知対象があれば 1 通だけ
 * Slack に送る。通知した銘柄コードを返す (ログ用)。
 */
export async function notifyBollingerScenarios(
	env: Env,
	scheduledTime: number,
): Promise<string[]> {
	const today = jstDate(scheduledTime);
	const rows = await readDailyRows(env, today);
	const alerts = selectBollingerAlerts(rows, today);
	const text = formatBollingerAlerts(today, alerts);
	if (text) await notifyBollinger(env, text);
	return alerts.map((a) => a.ticker);
}

if (import.meta.vitest) {
	const { describe, it, expect } = import.meta.vitest;

	const TODAY = "2026-12-01";
	const series = (closes: number[], last = TODAY): DailyRow[] =>
		closes.map((c, i) => ({
			date: addDays(last, i - (closes.length - 1)),
			high: c + 1,
			low: c - 1,
			close: c,
		}));
	// bollinger.ts のテストと同じ、直近のバンド幅が過去 120 本で最も狭くなる系列。
	const calm = (): number[] => [
		...Array.from({ length: 100 }, (_, i) => 100 + 8 * Math.sin(i / 3)),
		...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 100 : 100.5)),
	];

	describe("isAlert", () => {
		it("squeeze は前日も squeeze でも対象", () => {
			expect(isAlert("squeeze", "squeeze")).toBe(true);
			expect(isAlert("normal", "squeeze")).toBe(true);
		});
		it("expanding・walking は前日から変わった日だけ対象", () => {
			expect(isAlert("squeeze", "expanding")).toBe(true);
			expect(isAlert("expanding", "walking_upper")).toBe(true);
			expect(isAlert("normal", "walking_lower")).toBe(true);
			expect(isAlert("expanding", "expanding")).toBe(false);
			expect(isAlert("walking_upper", "walking_upper")).toBe(false);
		});
		it("normal・contracting・insufficient は対象外", () => {
			expect(isAlert("squeeze", "normal")).toBe(false);
			expect(isAlert("expanding", "contracting")).toBe(false);
			expect(isAlert("normal", "insufficient")).toBe(false);
		});
	});

	describe("selectBollingerAlerts", () => {
		it("squeeze と前日から expanding に変わった銘柄を、渡した順で選ぶ", () => {
			const out = selectBollingerAlerts(
				new Map([
					["285A", series(calm())],
					["6857", series([...calm(), 106])],
				]),
				TODAY,
			);
			expect(out.map((a) => [a.ticker, a.prevState, a.bands.state])).toEqual([
				["285A", "squeeze", "squeeze"],
				["6857", "squeeze", "expanding"],
			]);
		});
		it("最新足が当日でない銘柄・日足が無い銘柄・本数が足りない銘柄は除く", () => {
			const out = selectBollingerAlerts(
				new Map([
					["285A", series(calm(), "2026-11-30")],
					["6857", []],
					["6920", series(Array(30).fill(100))],
				]),
				TODAY,
			);
			expect(out).toEqual([]);
		});
	});

	describe("formatBollingerAlerts", () => {
		const bands: BollingerBands = {
			state: "expanding",
			middle: 1200,
			upper: 1234.5,
			lower: 1165.5,
			width_pct: 5.75,
			width_pctile: 8,
			atr: 20,
			scenarios: [
				{
					case: "upper",
					close: 1234.5,
					middle: 1203,
					upper: 1240.25,
					lower: 1165.75,
					width_pct: 6.19,
					width_chg_pct: 7.7,
				},
				{
					case: "flat",
					close: 1210,
					middle: 1201,
					upper: 1230,
					lower: 1172,
					width_pct: 4.83,
					width_chg_pct: -16,
				},
			],
			expand_above: 1221.12,
			expand_below: 1180,
		};

		it("対象が無ければ null", () => {
			expect(formatBollingerAlerts(TODAY, [])).toBeNull();
		});

		it("銘柄・状態・バンド幅と分位・シナリオの上限と下限・拡大の境目を並べる", () => {
			const text = formatBollingerAlerts(TODAY, [
				{ ticker: "285A", prevState: "squeeze", bands },
			]);
			expect(text?.split("\n")).toEqual([
				`📏 ボリバン (${TODAY}) 1銘柄 ※20日・±2σ・終値基準、分位は直近120本のバンド幅のうち今より狭い本の割合`,
				"",
				"*キオクシアホールディングス (285A)* 拡大 (前日: スクイーズ)",
				"バンド幅 5.75% (分位 8) 上限 1,234.5 / 中心 1,200 / 下限 1,165.5",
				"翌営業日の終値ごとのバンド:",
				"  現上限 1,234.5 → 上限 1,240.25 / 下限 1,165.75 (幅 +7.7%)",
				"  据え置き 1,210 → 上限 1,230 / 下限 1,172 (幅 -16.0%)",
				"拡大に転じる終値: 1,221.12 超 / 1,180 未満",
			]);
		});

		it("複数銘柄は空行で区切って 1 通にまとめ、名前の無いコードはコードで出す", () => {
			const text = formatBollingerAlerts(TODAY, [
				{ ticker: "285A", prevState: "squeeze", bands },
				{ ticker: "9999", prevState: "normal", bands },
			]) as string;
			expect(text.split("\n\n")).toHaveLength(3);
			expect(text).toContain("*9999 (9999)* 拡大 (前日: 通常)");
		});
	});
}
