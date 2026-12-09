// ボリンジャーバンド (20日・±2σ・終値基準・母標準偏差) の現状と、翌営業日の終値の仮定ごとのバンドを
// 決定論で算出する純粋関数群。D1 にも HTTP にも依存しない。

import type { DailyRow } from "./indicators";

const PERIOD = 20;
const K = 2;
const ATR_PERIOD = 14;
// バンド幅の分位をとる窓 (現在を含む本数)。
const PCTILE_WINDOW = 120;
// 分位が意味を持つ最少のバンド幅の本数。これ未満では状態を分類しない。
const MIN_PCTILE_WIDTHS = 20;
const SQUEEZE_PCTILE = 20;
// 前日比の 1 本だけでは日々の揺れで拡大・収縮が入れ替わるので、5 本前との比も条件にする。
const TREND_LOOKBACK = 5;
const EXPAND_RATIO = 1.2;
const CONTRACT_RATIO = 0.85;
const WALK_DAYS = 3;
const WALK_UPPER_B = 0.8;
const WALK_LOWER_B = 0.2;

export type BollingerState =
	| "squeeze"
	| "expanding"
	| "contracting"
	| "walking_upper"
	| "walking_lower"
	| "normal"
	| "insufficient";

export type BollingerScenarioCase =
	| "upper"
	| "plus_atr"
	| "flat"
	| "minus_atr"
	| "lower";

/** 翌営業日の終値を `close` と仮定したときの、翌日のバンド。 */
interface BollingerScenario {
	case: BollingerScenarioCase;
	close: number;
	middle: number;
	upper: number;
	lower: number;
	width_pct: number;
	/** 現在のバンド幅に対する翌日のバンド幅の変化率 (%)。 */
	width_chg_pct: number;
}

export interface BollingerBands {
	state: BollingerState;
	middle: number | null;
	upper: number | null;
	lower: number | null;
	/** (上限 - 下限) / 中心 × 100。 */
	width_pct: number | null;
	/** 現在を含む直近 120 本のバンド幅のうち、現在より狭い本の割合 (0〜100、整数)。 */
	width_pctile: number | null;
	/** シナリオの ±1ATR に使った ATR14 (TR の単純平均)。 */
	atr: number | null;
	/** 上側から順に upper・plus_atr・flat・minus_atr・lower。ATR を出せなければ ±ATR を欠く。 */
	scenarios: BollingerScenario[];
	/** 翌営業日の終値がこれを上回るとバンド幅が現在より広がる。 */
	expand_above: number | null;
	/** 翌営業日の終値がこれを下回るとバンド幅が現在より広がる。 */
	expand_below: number | null;
	/** 翌営業日の終値がこれを上回ると、その終値を含めた翌日の上限を上抜ける。 */
	break_above: number | null;
	/** 翌営業日の終値がこれを下回ると、その終値を含めた翌日の下限を下抜ける。 */
	break_below: number | null;
}

interface Band {
	middle: number;
	upper: number;
	lower: number;
	width_pct: number;
}

function round2(x: number): number {
	return Math.round(x * 100) / 100;
}
function round1(x: number): number {
	return Math.round(x * 10) / 10;
}

function bandOf(closes: number[]): Band {
	const n = closes.length;
	const mean = closes.reduce((a, b) => a + b, 0) / n;
	const variance = closes.reduce((a, c) => a + (c - mean) ** 2, 0) / n;
	const sd = Math.sqrt(variance);
	const upper = mean + K * sd;
	const lower = mean - K * sd;
	return {
		middle: mean,
		upper,
		lower,
		width_pct: mean > 0 ? ((upper - lower) / mean) * 100 : 0,
	};
}

// %b: 0 = 下限、1 = 上限。幅ゼロの日は中心 (0.5) とみなす。
function percentB(close: number, b: Band): number {
	const span = b.upper - b.lower;
	return span > 0 ? (close - b.lower) / span : 0.5;
}

function atr14(asc: DailyRow[]): number | null {
	if (asc.length < ATR_PERIOD + 1) return null;
	const trs: number[] = [];
	for (let i = asc.length - ATR_PERIOD; i < asc.length; i++) {
		const cur = asc[i];
		const prevClose = asc[i - 1].close;
		if (cur.high == null || cur.low == null || prevClose == null) return null;
		trs.push(
			Math.max(
				cur.high - cur.low,
				Math.abs(cur.high - prevClose),
				Math.abs(cur.low - prevClose),
			),
		);
	}
	return trs.reduce((a, b) => a + b, 0) / ATR_PERIOD;
}

function classify(bands: Band[], closes: number[]): BollingerState {
	const widths = bands.map((b) => b.width_pct).slice(-PCTILE_WINDOW);
	if (widths.length < MIN_PCTILE_WIDTHS) return "insufficient";
	// bands[i] は closes[i + PERIOD - 1] を最新とする窓。
	const offset = PERIOD - 1;
	const last = bands.length - 1;

	const walk = (pred: (pb: number) => boolean): boolean => {
		for (let d = 0; d < WALK_DAYS; d++) {
			const i = last - d;
			if (!pred(percentB(closes[i + offset], bands[i]))) return false;
		}
		return true;
	};
	const midNow = bands[last].middle;
	const midBefore = bands[last - WALK_DAYS + 1].middle;
	if (midNow > midBefore && walk((pb) => pb >= WALK_UPPER_B))
		return "walking_upper";
	if (midNow < midBefore && walk((pb) => pb <= WALK_LOWER_B))
		return "walking_lower";

	const w = bands[last].width_pct;
	const wPrev = bands[last - 1].width_pct;
	const wBack = bands[last - TREND_LOOKBACK].width_pct;
	if (w > wPrev && w >= wBack * EXPAND_RATIO) return "expanding";

	const pctile = widthPctile(widths);
	if (pctile != null && pctile <= SQUEEZE_PCTILE) return "squeeze";

	if (w < wPrev && w <= wBack * CONTRACT_RATIO) return "contracting";
	return "normal";
}

// 現在を除く本数で割るので、窓内の最大は 100、全本が同じ幅なら 0 になる。
function widthPctile(widths: number[]): number | null {
	if (widths.length < MIN_PCTILE_WIDTHS) return null;
	const cur = widths[widths.length - 1];
	const narrower = widths.slice(0, -1).filter((w) => w < cur).length;
	return Math.floor((narrower / (widths.length - 1)) * 100);
}

// 翌日の窓 = 直近 19 本 + 終値 X。翌日のバンド幅 (%) が現在と等しくなる X を、
// 現在の中心 ref からの差 Y = X - ref で解く (価格の二乗和をそのまま使うと高値株で桁落ちする)。
// σ'/m' = σ/m = r を二乗し、T1, T2 を直近 19 本の (close - ref) の和と二乗和、U = 20·ref + T1 とおくと
//   (20 - 1 - r²)Y² - 2(T1 + r²U)Y + 20·T2 - T1² - r²U² = 0。
// X = 抜ける最古の終値なら窓の中身は今日と同じなので、それが常に根の一方になり判別式は負にならない。
// 丸め誤差で負になった分は 0 に寄せる。
function expandThresholds(
	closes: number[],
	cur: Band,
): { above: number; below: number } {
	const ref = cur.middle;
	const rest = closes.slice(-(PERIOD - 1)).map((c) => c - ref);
	const t1 = rest.reduce((a, b) => a + b, 0);
	const t2 = rest.reduce((a, b) => a + b * b, 0);
	const sd = (cur.upper - cur.middle) / K;
	const r2 = ref > 0 ? (sd / ref) ** 2 : 0;
	const u = PERIOD * ref + t1;
	const a = PERIOD - 1 - r2;
	const b = -2 * (t1 + r2 * u);
	const c = PERIOD * t2 - t1 * t1 - r2 * u * u;
	const sq = Math.sqrt(Math.max(0, b * b - 4 * a * c));
	return {
		above: round2(ref + (-b + sq) / (2 * a)),
		below: round2(ref + (-b - sq) / (2 * a)),
	};
}

// 翌日の終値 X は翌日の中心と σ も動かすので、今日の上限・下限は境目にならない。
// 直近 19 本の平均 μ・母標準偏差 s で X - m' = ±Kσ' を解くと X = μ ± K·√(20 / (20 - 1 - K²))·s。
function breakThresholds(closes: number[]): { above: number; below: number } {
	const rest = closes.slice(-(PERIOD - 1));
	const n = rest.length;
	const mu = rest.reduce((a, b) => a + b, 0) / n;
	const s = Math.sqrt(rest.reduce((a, c) => a + (c - mu) ** 2, 0) / n);
	const half = K * Math.sqrt(PERIOD / (PERIOD - 1 - K * K)) * s;
	return { above: round2(mu + half), below: round2(mu - half) };
}

/**
 * 日足 (昇順・降順どちらでも可) からボリンジャーバンドの現状と翌営業日のシナリオを算出する。
 * 終値が null の行は除いて数える。終値が 20 本未満なら値はすべて null・シナリオは空・state は insufficient。
 * state の分類には 39 本 (バンド幅 20 本) 以上が要り、分位は 139 本で 120 本ぶんの窓が埋まる。
 * 価格・バンド幅は小数 2 桁、変化率は小数 1 桁に四捨五入する。
 */
export function computeBollinger(rows: DailyRow[]): BollingerBands {
	const asc = rows
		.filter((r) => r.close != null)
		.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
	const closes = asc.map((r) => r.close as number);
	if (closes.length < PERIOD) {
		return {
			state: "insufficient",
			middle: null,
			upper: null,
			lower: null,
			width_pct: null,
			width_pctile: null,
			atr: null,
			scenarios: [],
			expand_above: null,
			expand_below: null,
			break_above: null,
			break_below: null,
		};
	}

	const bands: Band[] = [];
	for (let i = PERIOD; i <= closes.length; i++) {
		bands.push(bandOf(closes.slice(i - PERIOD, i)));
	}
	const cur = bands[bands.length - 1];
	const lastClose = closes[closes.length - 1];
	const atr = atr14(asc);

	const rest = closes.slice(-(PERIOD - 1));
	const scenario = (
		c: BollingerScenarioCase,
		close: number,
	): BollingerScenario => {
		const next = bandOf([...rest, close]);
		return {
			case: c,
			close: round2(close),
			middle: round2(next.middle),
			upper: round2(next.upper),
			lower: round2(next.lower),
			width_pct: round2(next.width_pct),
			width_chg_pct:
				cur.width_pct > 0
					? round1((next.width_pct / cur.width_pct - 1) * 100)
					: 0,
		};
	};
	const scenarios: BollingerScenario[] = [scenario("upper", cur.upper)];
	if (atr != null) scenarios.push(scenario("plus_atr", lastClose + atr));
	scenarios.push(scenario("flat", lastClose));
	if (atr != null) scenarios.push(scenario("minus_atr", lastClose - atr));
	scenarios.push(scenario("lower", cur.lower));

	const th = expandThresholds(closes, cur);
	const br = breakThresholds(closes);

	return {
		state: classify(bands, closes),
		middle: round2(cur.middle),
		upper: round2(cur.upper),
		lower: round2(cur.lower),
		width_pct: round2(cur.width_pct),
		width_pctile: widthPctile(
			bands.map((b) => b.width_pct).slice(-PCTILE_WINDOW),
		),
		atr: atr == null ? null : round2(atr),
		scenarios,
		expand_above: th.above,
		expand_below: th.below,
		break_above: br.above,
		break_below: br.below,
	};
}

if (import.meta.vitest) {
	const { describe, it, expect } = import.meta.vitest;

	const series = (closes: number[], spread = 1): DailyRow[] =>
		closes.map((c, i) => ({
			date: `d${String(i).padStart(4, "0")}`,
			high: c + spread,
			low: c - spread,
			close: c,
		}));

	// 前半に値幅のある往復、後半に狭い往復を置いて、直近の幅が過去 120 本で最も狭くなる系列。
	// 後半は 2 進で割り切れる値にして、同じ構成の窓のバンド幅が丸め誤差で食い違わないようにする。
	const calmAfterSwing = (): number[] => [
		...Array.from({ length: 100 }, (_, i) => 100 + 8 * Math.sin(i / 3)),
		...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 100 : 100.5)),
	];

	describe("computeBollinger", () => {
		it("終値が 20 本未満は insufficient で値もシナリオも出さない", () => {
			const out = computeBollinger(series(Array(19).fill(100)));
			expect(out.state).toBe("insufficient");
			expect(out.upper).toBeNull();
			expect(out.scenarios).toEqual([]);
			expect(out.break_above).toBeNull();
		});

		it("バンドは出せても幅の履歴が 20 本に満たなければ state は insufficient", () => {
			const out = computeBollinger(
				series(Array.from({ length: 30 }, (_, i) => 100 + i)),
			);
			expect(out.state).toBe("insufficient");
			expect(out.upper).not.toBeNull();
			expect(out.width_pctile).toBeNull();
		});

		it("101〜120 の終値で中心・上限・下限・幅が手計算と一致する", () => {
			// 平均 110.5、母分散 (20² - 1) / 12 = 33.25。
			const sd = Math.sqrt(33.25);
			const out = computeBollinger(
				series(Array.from({ length: 20 }, (_, i) => 101 + i)),
			);
			expect(out.middle).toBe(110.5);
			expect(out.upper).toBe(round2(110.5 + 2 * sd));
			expect(out.lower).toBe(round2(110.5 - 2 * sd));
			expect(out.width_pct).toBe(round2(((4 * sd) / 110.5) * 100));
		});

		it("据え置き・±ATR のシナリオが手計算の翌日窓と一致する", () => {
			const out = computeBollinger(
				series(Array.from({ length: 20 }, (_, i) => 101 + i)),
			);
			// high/low = close±1 の 1 刻み上昇なので TR は毎日 2。
			expect(out.atr).toBe(2);
			const byCase = Object.fromEntries(out.scenarios.map((s) => [s.case, s]));
			expect(out.scenarios.map((s) => s.case)).toEqual([
				"upper",
				"plus_atr",
				"flat",
				"minus_atr",
				"lower",
			]);

			// 据え置き: 窓は 102〜120 と 120。和 2229、二乗和 234669 + 14400 = 249069。
			// 平均 111.45、母分散 249069/20 - 111.45² = 32.3475。
			const flatSd = Math.sqrt(32.3475);
			expect(byCase.flat.close).toBe(120);
			expect(byCase.flat.middle).toBe(111.45);
			expect(byCase.flat.upper).toBe(round2(111.45 + 2 * flatSd));
			expect(byCase.flat.lower).toBe(round2(111.45 - 2 * flatSd));
			const curWidth = (4 * Math.sqrt(33.25)) / 110.5;
			const flatWidth = (4 * flatSd) / 111.45;
			expect(byCase.flat.width_chg_pct).toBe(
				round1((flatWidth / curWidth - 1) * 100),
			);
			expect(byCase.flat.width_chg_pct).toBeLessThan(0);

			// +ATR: 窓は 102〜120 と 122。和 2231、二乗和 234669 + 14884 = 249553。
			// 平均 111.55、母分散 249553/20 - 111.55² = 12477.65 - 12443.4025 = 34.2475。
			const upSd = Math.sqrt(34.2475);
			expect(byCase.plus_atr.close).toBe(122);
			expect(byCase.plus_atr.middle).toBe(111.55);
			expect(byCase.plus_atr.upper).toBe(round2(111.55 + 2 * upSd));
			expect(byCase.plus_atr.lower).toBe(round2(111.55 - 2 * upSd));

			// -ATR: 窓は 102〜120 と 118。和 2227、二乗和 234669 + 13924 = 248593。
			// 平均 111.35、母分散 248593/20 - 111.35² = 12429.65 - 12398.8225 = 30.8275。
			const downSd = Math.sqrt(30.8275);
			expect(byCase.minus_atr.close).toBe(118);
			expect(byCase.minus_atr.middle).toBe(111.35);
			expect(byCase.minus_atr.upper).toBe(round2(111.35 + 2 * downSd));
		});

		it("上限・下限シナリオは現在の上限・下限を翌日の終値に置く", () => {
			const out = computeBollinger(series(calmAfterSwing()));
			const up = out.scenarios.find((s) => s.case === "upper");
			const down = out.scenarios.find((s) => s.case === "lower");
			expect(up?.close).toBe(out.upper);
			expect(down?.close).toBe(out.lower);
			expect(up?.width_chg_pct as number).toBeGreaterThan(0);
			expect(down?.width_chg_pct as number).toBeGreaterThan(0);
		});

		it("拡大の境目ちょうどの終値では翌日のバンド幅が現在と等しい", () => {
			const closes = calmAfterSwing();
			const out = computeBollinger(series(closes));
			const above = out.expand_above as number;
			const below = out.expand_below as number;
			expect(above).toBeGreaterThan(closes[closes.length - 1]);
			expect(below).toBeLessThan(closes[closes.length - 1]);
			const cur = bandOf(closes.slice(-20)).width_pct;
			const rest = closes.slice(-19);
			expect(bandOf([...rest, above]).width_pct).toBeCloseTo(cur, 2);
			expect(bandOf([...rest, below]).width_pct).toBeCloseTo(cur, 2);
			expect(bandOf([...rest, above + 1]).width_pct).toBeGreaterThan(cur);
			expect(bandOf([...rest, below - 1]).width_pct).toBeGreaterThan(cur);
			expect(bandOf([...rest, (above + below) / 2]).width_pct).toBeLessThan(
				cur,
			);
		});

		it("抜けの境目ちょうどの終値は翌日の上限・下限に一致し、その外側で抜ける", () => {
			const closes = calmAfterSwing().map((c) => c * 500);
			const out = computeBollinger(series(closes));
			const above = out.break_above as number;
			const below = out.break_below as number;
			const rest = closes.slice(-19);
			expect(bandOf([...rest, above]).upper).toBeCloseTo(above, 1);
			expect(bandOf([...rest, below]).lower).toBeCloseTo(below, 1);
			expect(above).toBeGreaterThan(out.upper as number);
			expect(below).toBeLessThan(out.lower as number);
			expect(above + 1).toBeGreaterThan(bandOf([...rest, above + 1]).upper);
			expect(above - 1).toBeLessThan(bandOf([...rest, above - 1]).upper);
			expect(below - 1).toBeLessThan(bandOf([...rest, below - 1]).lower);
			expect(below + 1).toBeGreaterThan(bandOf([...rest, below + 1]).lower);
		});

		it("境目の一方は翌日に窓から抜ける最古の終値になる", () => {
			const closes = calmAfterSwing();
			const out = computeBollinger(series(closes));
			expect(out.expand_below).toBe(closes[closes.length - 20]);
		});

		it("高値株でも境目ちょうどの終値で翌日のバンド幅が現在と等しい", () => {
			const closes = calmAfterSwing().map((c) => c * 500);
			const out = computeBollinger(series(closes));
			const cur = bandOf(closes.slice(-20)).width_pct;
			const rest = closes.slice(-19);
			expect(
				bandOf([...rest, out.expand_above as number]).width_pct,
			).toBeCloseTo(cur, 3);
			expect(out.expand_below).toBe(closes[closes.length - 20]);
		});

		it("横ばいが続いた系列は squeeze", () => {
			const out = computeBollinger(series(calmAfterSwing()));
			expect(out.width_pctile).toBe(0);
			expect(out.state).toBe("squeeze");
		});

		it("横ばいから急に動いた系列は expanding", () => {
			const closes = [...calmAfterSwing(), 106];
			const out = computeBollinger(series(closes));
			expect(out.state).toBe("expanding");
		});

		it("上限に沿って上がる系列は walking_upper", () => {
			const closes = [
				...calmAfterSwing(),
				...Array.from({ length: 15 }, (_, i) => 100.5 + 1.5 * (i + 1)),
			];
			const out = computeBollinger(series(closes));
			expect(out.state).toBe("walking_upper");
		});

		it("下限に沿って下がる系列は walking_lower", () => {
			const closes = [
				...calmAfterSwing(),
				...Array.from({ length: 15 }, (_, i) => 100 - 1.5 * (i + 1)),
			];
			const out = computeBollinger(series(closes));
			expect(out.state).toBe("walking_lower");
		});

		it("大きな往復から落ち着いていく途中は contracting", () => {
			const closes = [
				...Array.from({ length: 100 }, (_, i) => 100 + 2 * Math.sin(i / 3)),
				...Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 90 : 110)),
				...Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? 100 : 100.5)),
			];
			const out = computeBollinger(series(closes));
			expect(out.state).toBe("contracting");
		});

		it("降順入力でも昇順と同じ結果で、入力を破壊しない", () => {
			const asc = series(calmAfterSwing());
			const desc = asc.slice().reverse();
			const snapshot = JSON.stringify(desc);
			expect(computeBollinger(desc)).toEqual(computeBollinger(asc));
			expect(JSON.stringify(desc)).toBe(snapshot);
		});

		it("high/low が欠けて ATR を出せなければ ±ATR のシナリオを除く", () => {
			const rows = series(calmAfterSwing());
			rows[rows.length - 1].high = null;
			const out = computeBollinger(rows);
			expect(out.atr).toBeNull();
			expect(out.scenarios.map((s) => s.case)).toEqual([
				"upper",
				"flat",
				"lower",
			]);
		});
	});
}
