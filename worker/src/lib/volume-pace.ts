// 需給イベントの日を除いた平常日の平均出来高と、時間帯ごとの秒間出来高・当日ペースを決定論で求める
// 純粋関数群。D1 にも HTTP にもサーバ時計にも依存せず、今日と今の時刻は引数で受け取る。

import {
	calendarEventDates,
	jpSqDates,
	type MacroEventRow,
} from "./event-context";
import { latestTseBusinessDay, nextTseBusinessDay } from "./market-calendar";
import { type JstNow, jstClock } from "./market-phase";
import { addDays } from "./utils";

const EXCLUSION_WINDOW_DAYS = 60;
const OUTLIER_X = 3;
const BASIS_DAYS = 20;
const BASIS_LOOKBACK = 70;
const MIN_BASIS_DAYS = 10;
const MIN_FRAME_COVERAGE = 0.8;
const MIN_PROFILE_DAYS = 5;
const MIN_PACE_FRAC = 0.1;
// 浮動小数の誤差で 2.0 が 1.9999… になり切り捨てで 1.9 に落ちるのを防ぐ。
const FLOOR_EPS = 1e-9;

const OPEN = 9 * 60;
const AM_CLOSE = 11 * 60 + 30;
const PM_OPEN = 12 * 60 + 30;
const CLOSE = 15 * 60 + 30;
const SESSION_MIN = AM_CLOSE - OPEN + (CLOSE - PM_OPEN);
const SESSION_FRAMES = SESSION_MIN / 5;

export type ExclusionReason =
	| "earnings"
	| "sq"
	| "index_rebalance"
	| "index_change"
	| "ex_dividend"
	| "outlier";

export interface VolumeExclusion {
	date: string;
	reason: ExclusionReason;
}

/** daily の 1 行のうち、出来高の計算に使うフィールド。 */
export interface VolumeDay {
	date: string;
	volume?: number | null;
}

/** prices の 5 分足スナップショット 1 行。volume は当日の累積出来高。 */
export interface PriceSnapshot {
	slot?: string | null;
	quote_time?: string | null;
	volume?: number | null;
}

export interface ExclusionInput {
	/** JST の暦日 (YYYY-MM-DD)。この日より前の 60 営業日が対象になる。 */
	today: string;
	/** 銘柄コード。macro_events の kind=index_change:<code> を拾うのに使う。 */
	code: string;
	dailyDesc: VolumeDay[];
	/** earnings_quarters の行。announced_at (YYYY-MM-DD) だけを読む。 */
	quarters: { announced_at?: string | null }[];
	/** earnings.forecast_period ("2027.03" = 3 月期末)。 */
	forecastPeriod?: string | null;
	macroRows: MacroEventRow[];
}

export interface NormalAvgVolume {
	/** 平常日の出来高の平均 (整数に切り捨て)。平常日が 10 日未満なら null。 */
	avg_volume: number | null;
	days: number;
	from: string | null;
	to: string | null;
	/** 平均に使った日 (昇順)。 */
	dates: string[];
}

interface DayCurve {
	date: string;
	total: number;
	/** [JST の 0 時からの分, その時点までの累積出来高]。分の昇順で、累積は単調非減少。 */
	points: [number, number][];
}

export interface IntradayProfile {
	profile: "intraday" | "flat";
	profile_days: number;
	/** BANDS と同じ順の、1 日の出来高に対する各時間帯の割合 (0〜1)。合計 1。 */
	shares: number[];
	/** 重みを求めた日の累積出来高の推移 (日付の昇順)。flat なら空。 */
	curves: DayCurve[];
}

export interface VolumeBand {
	from: string;
	to: string;
	share_pct: number;
	/** 板寄せの時間帯は秒あたりに意味が無いので null。 */
	per_sec: number | null;
}

export interface VolumePace {
	status: "ok" | "insufficient";
	avg_volume: number | null;
	basis_days: number;
	basis_from: string | null;
	basis_to: string | null;
	excluded: VolumeExclusion[];
	profile: "intraday" | "flat" | null;
	profile_days: number;
	bands: VolumeBand[];
	current_band: { from: string; to: string };
	per_sec_now: number | null;
	pace_x: number | null;
	per_sec_today: number | null;
}

export interface VolumePaceInput extends Omit<ExclusionInput, "today"> {
	/** 今の時刻。TZ 付き ISO8601 か、JST のローカル時刻 "YYYY-MM-DD[T ]HH:MM"。 */
	now: string;
	/** 平常日と当日の 5 分足スナップショット (順不同)。 */
	snapshots: PriceSnapshot[];
}

interface BandDef {
	from: string;
	to: string;
	start: number;
	end: number;
	auction: boolean;
}

function band(from: string, to: string, auction = false): BandDef {
	return { from, to, start: hmToMin(from), end: hmToMin(to), auction };
}

const BANDS: BandDef[] = [
	band("09:00", "09:15"),
	band("09:15", "10:00"),
	band("10:00", "11:00"),
	band("11:00", "11:30"),
	band("12:30", "13:00"),
	band("13:00", "14:30"),
	band("14:30", "15:25"),
	band("15:25", "15:30", true),
];
const OPENING_BAND = 0;
const AFTERNOON_OPENING_BAND = 4;

function hmToMin(hm: string): number {
	const [h, m] = hm.split(":").map(Number);
	return h * 60 + m;
}

function clockMin(c: JstNow): number {
	return Math.floor(c.hm / 100) * 60 + (c.hm % 100);
}

function clamp(x: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, x));
}

function floorInt(x: number): number {
	return Math.floor(x + FLOOR_EPS);
}

function floor1(x: number): number {
	return Math.floor(x * 10 + FLOOR_EPS) / 10;
}

function byDate<T extends { date: string }>(a: T, b: T): number {
	return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

function isTseBusinessDay(date: string): boolean {
	return latestTseBusinessDay(date) === date;
}

function prevTseBusinessDay(date: string): string {
	return latestTseBusinessDay(addDays(date, -1));
}

function nextYm(ym: string): string {
	const [y, m] = ym.split("-").map(Number);
	return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

function median(xs: number[]): number {
	const s = xs.slice().sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function hasVolume(v: number | null | undefined): v is number {
	return v != null && Number.isFinite(v);
}

// today より前の 60 営業日 (東証カレンダー)。
function exclusionWindow(today: string): { from: string; to: string } {
	const to = prevTseBusinessDay(today);
	let from = to;
	for (let i = 1; i < EXCLUSION_WINDOW_DAYS; i++)
		from = prevTseBusinessDay(from);
	return { from, to };
}

// 決算期末と中間期末の月末を権利確定日とし、その 2 営業日前 (権利付最終日) と 1 営業日前 (権利落ち日)。
function exDividendDates(
	from: string,
	to: string,
	forecastPeriod: string | null | undefined,
): string[] {
	const m = (forecastPeriod ?? "").match(/^\d{4}\.(\d{2})$/);
	if (!m) return [];
	const fyMonth = Number(m[1]);
	if (fyMonth < 1 || fyMonth > 12) return [];
	const months = new Set([fyMonth, ((fyMonth + 5) % 12) + 1]);
	const out: string[] = [];
	for (let ym = from.slice(0, 7); ym <= to.slice(0, 7); ym = nextYm(ym)) {
		if (!months.has(Number(ym.slice(5, 7)))) continue;
		const record = latestTseBusinessDay(addDays(`${nextYm(ym)}-01`, -1));
		const exDate = prevTseBusinessDay(record);
		out.push(prevTseBusinessDay(exDate), exDate);
	}
	return out;
}

/**
 * today より前の 60 営業日のうち、出来高が需給イベントで歪む日を {date, reason} で日付の昇順に返す。
 * 1 日に複数の理由が重なるときは earnings → sq → index_rebalance → index_change → ex_dividend の
 * 先にあるものを 1 つだけ付ける。outlier は、それらを除いて残った日のうち出来高が中央値の 3 倍を超える日。
 */
export function volumeExclusionDays(
	input: ExclusionInput,
): VolumeExclusion[] {
	const { from, to } = exclusionWindow(input.today);
	const reasons = new Map<string, ExclusionReason>();
	const add = (date: string, reason: ExclusionReason) => {
		if (date < from || date > to || reasons.has(date)) return;
		if (isTseBusinessDay(date)) reasons.set(date, reason);
	};

	for (const q of input.quarters) {
		const a = (q.announced_at ?? "").slice(0, 10);
		if (!YMD.test(a)) continue;
		// 引け後の発表は翌営業日に反応が出る。
		add(a, "earnings");
		add(nextTseBusinessDay(a), "earnings");
	}
	for (const sq of jpSqDates(from, to)) add(sq.date, "sq");
	for (const e of calendarEventDates(from, to))
		if (e.kind === "index_rebalance") add(e.date, "index_rebalance");
	for (const r of input.macroRows) {
		if (r.kind !== `index_change:${input.code}`) continue;
		const eff = r.jst_effect_date || r.date;
		if (YMD.test(eff)) add(eff, "index_change");
	}
	for (const d of exDividendDates(from, to, input.forecastPeriod))
		add(d, "ex_dividend");

	const rest = input.dailyDesc.filter(
		(r) =>
			r.date >= from &&
			r.date <= to &&
			hasVolume(r.volume) &&
			!reasons.has(r.date),
	);
	if (rest.length > 0) {
		const med = median(rest.map((r) => r.volume as number));
		if (med > 0)
			for (const r of rest)
				if ((r.volume as number) > med * OUTLIER_X) add(r.date, "outlier");
	}

	return [...reasons]
		.map(([date, reason]) => ({ date, reason }))
		.sort(byDate);
}

/**
 * 除外日を除いた直近 20 日の出来高の平均。直近 70 本の中で遡り、平常日が 10 日未満なら avg_volume を
 * null にする。dailyDesc には確定した日足だけを渡す (当日のザラ場中の足は含めない)。
 */
export function normalAvgVolume(
	dailyDesc: VolumeDay[],
	exclusions: VolumeExclusion[],
): NormalAvgVolume {
	const excluded = new Set(exclusions.map((e) => e.date));
	const basis = dailyDesc
		.slice()
		.sort((a, b) => byDate(b, a))
		.slice(0, BASIS_LOOKBACK)
		.filter((r) => hasVolume(r.volume) && !excluded.has(r.date))
		.slice(0, BASIS_DAYS)
		.reverse();
	const dates = basis.map((r) => r.date);
	const span = {
		days: basis.length,
		from: dates[0] ?? null,
		to: dates[dates.length - 1] ?? null,
		dates,
	};
	if (basis.length < MIN_BASIS_DAYS) return { avg_volume: null, ...span };
	const sum = basis.reduce((a, r) => a + (r.volume as number), 0);
	return { avg_volume: Math.floor(sum / basis.length), ...span };
}

// quote_time を JST として読む。quote_time が無い行の slot は fetched_at (UTC) を 5 分に丸めたもの
// (timeseries.ts の slot5min) なので、JST のローカル時刻ではなく UTC として読む。
function snapshotClock(s: PriceSnapshot): JstNow | null {
	if (s.quote_time) return jstClock(s.quote_time);
	if (s.slot) return jstClock(`${s.slot}Z`);
	return null;
}

function groupByDate(
	snapshots: PriceSnapshot[],
): Map<string, [number, number][]> {
	const out = new Map<string, [number, number][]>();
	for (const s of snapshots) {
		if (!hasVolume(s.volume)) continue;
		const c = snapshotClock(s);
		if (!c) continue;
		const pts = out.get(c.date) ?? [];
		pts.push([clockMin(c), s.volume]);
		out.set(c.date, pts);
	}
	return out;
}

function isSessionMin(min: number): boolean {
	return (min >= OPEN && min < AM_CLOSE) || (min >= PM_OPEN && min < CLOSE);
}

// 引けのスナップショット (15:30 以降) が無い日は、引けの板寄せの出来高も日の合計も分からないので使わない。
function dayCurve(date: string, raw: [number, number][]): DayCurve | null {
	const sorted = raw.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const frames = new Set(
		sorted.filter(([m]) => isSessionMin(m)).map(([m]) => Math.floor(m / 5)),
	);
	if (frames.size < SESSION_FRAMES * MIN_FRAME_COVERAGE) return null;
	if (!sorted.some(([m]) => m >= CLOSE)) return null;
	let max = 0;
	const points = sorted.map(([m, v]): [number, number] => {
		max = Math.max(max, v);
		return [m, max];
	});
	const total = cumAt(points, CLOSE);
	return total > 0 ? { date, total, points } : null;
}

function cumAt(points: [number, number][], min: number): number {
	let v = 0;
	for (const [m, c] of points) {
		if (m > min) break;
		v = c;
	}
	return v;
}

function sessionElapsedMin(min: number): number {
	return (
		clamp(min - OPEN, 0, AM_CLOSE - OPEN) +
		clamp(min - PM_OPEN, 0, CLOSE - PM_OPEN)
	);
}

function flatShares(): number[] {
	return BANDS.map((b) => (b.end - b.start) / SESSION_MIN);
}

/**
 * normalDays (平常日) の 5 分足スナップショットから、時間帯ごとの出来高の割合を求める。
 * 立会の 5 分枠の 8 割以上と引けのスナップショットがそろった日だけを使い、そうした日が 5 日未満なら
 * 立会時間に比例させた均等の重み (profile=flat) にする。
 */
export function intradayProfile(
	snapshots: PriceSnapshot[],
	normalDays: string[],
): IntradayProfile {
	const snapsByDate = groupByDate(snapshots);
	const curves = [...new Set(normalDays)]
		.sort()
		.map((d) => dayCurve(d, snapsByDate.get(d) ?? []))
		.filter((c): c is DayCurve => c !== null);
	if (curves.length < MIN_PROFILE_DAYS)
		return {
			profile: "flat",
			profile_days: 0,
			shares: flatShares(),
			curves: [],
		};
	const grand = curves.reduce((a, c) => a + c.total, 0);
	const shares = BANDS.map((b, i) => {
		// 前場引けから後場寄りまでは約定が無いので、12:30 の帯の起点は 11:30 の累積にする。
		const startAt = i === 0 ? null : BANDS[i - 1].end;
		const inc = curves.reduce((a, c) => {
			const start = startAt === null ? 0 : cumAt(c.points, startAt);
			return a + cumAt(c.points, b.end) - start;
		}, 0);
		return inc / grand;
	});
	return {
		profile: "intraday",
		profile_days: curves.length,
		shares,
		curves,
	};
}

// 平常日が min (JST 0 時からの分) までに 1 日の出来高の何割をこなしたかの平均。
function cumFracAt(p: IntradayProfile, min: number): number {
	if (p.profile === "flat") return sessionElapsedMin(min) / SESSION_MIN;
	const sum = p.curves.reduce(
		(a, c) => a + cumAt(c.points, min) / c.total,
		0,
	);
	return sum / p.curves.length;
}

/** 時間帯ごとの割合 (%) と、平常日の平均 × 割合 ÷ 時間帯の秒数を切り捨てた秒間出来高。 */
function bandsOf(avg: number, shares: number[]): VolumeBand[] {
	return BANDS.map((b, i) => ({
		from: b.from,
		to: b.to,
		share_pct: Math.round(shares[i] * 1000) / 10,
		per_sec: b.auction
			? null
			: floorInt((avg * shares[i]) / ((b.end - b.start) * 60)),
	}));
}

function isOpenDay(c: JstNow): boolean {
	return c.dow <= 5 && isTseBusinessDay(c.date);
}

// 寄り前・引け後・休場日は次の立会の寄り、昼休みは後場の寄りの帯を返す。
function currentBandIndex(c: JstNow): number {
	const min = clockMin(c);
	if (!isOpenDay(c) || min < OPEN || min >= CLOSE) return OPENING_BAND;
	if (min >= AM_CLOSE && min < PM_OPEN) return AFTERNOON_OPENING_BAND;
	return BANDS.findIndex((b) => min >= b.start && min < b.end);
}

// 当日の累積出来高を、平常日の同じ時刻までの累積割合で割った 1 日換算の、平常日の平均に対する倍率。
// 時刻は now ではなく当日の最新スナップショットの時刻で揃え、取得の遅れで割合がずれないようにする。
function paceX(
	c: JstNow,
	snapshots: PriceSnapshot[],
	profile: IntradayProfile,
	avg: number,
): number | null {
	const nowMin = clockMin(c);
	if (!isOpenDay(c) || !isSessionMin(nowMin) || avg <= 0) return null;
	const today = (groupByDate(snapshots).get(c.date) ?? []).filter(
		([m]) => m <= nowMin,
	);
	if (today.length === 0) return null;
	const at = Math.max(...today.map(([m]) => m));
	const cum = Math.max(...today.map(([, v]) => v));
	const frac = cumFracAt(profile, at);
	if (frac < MIN_PACE_FRAC) return null;
	return floor1(cum / frac / avg);
}

/**
 * 平常日の平均出来高・除外日・時間帯ごとの秒間出来高・今の時間帯・当日ペースをまとめる。
 * 同じ入力なら同じ結果を返す。平常日が足りなければ status=insufficient で、時刻だけで決まる
 * current_band と除外日以外を null・空にする。
 * @throws {RangeError} now が日時として読めないとき
 */
export function buildVolumePace(input: VolumePaceInput): VolumePace {
	const clock = jstClock(input.now);
	if (!clock) throw new RangeError(`invalid now: ${input.now}`);
	const today = clock.date;
	const past = input.dailyDesc.filter((r) => r.date < today);
	const excluded = volumeExclusionDays({ ...input, today, dailyDesc: past });
	const basis = normalAvgVolume(past, excluded);
	const cur = BANDS[currentBandIndex(clock)];
	const current_band = { from: cur.from, to: cur.to };
	const common = {
		basis_days: basis.days,
		basis_from: basis.from,
		basis_to: basis.to,
		excluded,
		current_band,
	};
	if (basis.avg_volume === null)
		return {
			status: "insufficient",
			avg_volume: null,
			...common,
			profile: null,
			profile_days: 0,
			bands: [],
			per_sec_now: null,
			pace_x: null,
			per_sec_today: null,
		};

	const avg = basis.avg_volume;
	const profile = intradayProfile(input.snapshots, basis.dates);
	const bands = bandsOf(avg, profile.shares);
	const per_sec_now = bands[currentBandIndex(clock)].per_sec;
	const pace_x = paceX(clock, input.snapshots, profile, avg);
	return {
		status: "ok",
		avg_volume: avg,
		...common,
		profile: profile.profile,
		profile_days: profile.profile_days,
		bands,
		per_sec_now,
		pace_x,
		per_sec_today:
			per_sec_now === null || pace_x === null
				? null
				: floorInt(per_sec_now * pace_x),
	};
}

if (import.meta.vitest) {
	const { describe, it, expect } = import.meta.vitest;

	const TODAY = "2026-12-01";

	const tseDays = (from: string, to: string): string[] => {
		const out: string[] = [];
		for (let d = from; d <= to; d = addDays(d, 1))
			if (isTseBusinessDay(d)) out.push(d);
		return out;
	};

	const dailyOf = (vol: (date: string) => number): VolumeDay[] =>
		tseDays("2026-08-03", "2026-11-30")
			.reverse()
			.map((date) => ({ date, volume: vol(date) }));

	const NORMAL = 1_000_000;
	const EVENT_DAYS = [
		"2026-08-31",
		"2026-09-11",
		"2026-09-18",
		"2026-09-28",
		"2026-09-29",
		"2026-10-01",
		"2026-10-09",
		"2026-10-15",
		"2026-10-30",
		"2026-11-10",
		"2026-11-11",
		"2026-11-13",
		"2026-11-30",
	];
	const OUTLIER_DAY = "2026-11-19";
	const eventDaily = dailyOf((d) =>
		d === OUTLIER_DAY
			? 9 * NORMAL
			: EVENT_DAYS.includes(d)
				? 3 * NORMAL
				: NORMAL,
	);

	const base = {
		code: "6920",
		quarters: [
			{ announced_at: "2026-08-06" },
			{ announced_at: "2026-11-10" },
		],
		forecastPeriod: "2027.03",
		macroRows: [
			{
				date: "2026-10-15",
				kind: "index_change:6920",
				label: "6920 日経225採用",
				impact: "high",
			},
			{
				date: "2026-10-20",
				kind: "index_change:9999",
				label: "他銘柄の採用",
				impact: "high",
			},
			{ date: "2026-10-21", kind: "fomc", label: "FOMC", impact: "high" },
		] satisfies MacroEventRow[],
	};

	// 寄りと引け前に厚く昼前後に薄い 1 日。1 分あたりの出来高と、寄り・後場寄り・引けの板寄せの出来高。
	const rate = (m: number) =>
		m < hmToMin("09:15")
			? 8000
			: m < hmToMin("10:00")
				? 4000
				: m < AM_CLOSE
					? 2000
					: m < hmToMin("14:30")
						? 1500
						: 3000;
	const synthCum = (min: number): number => {
		let v = min >= OPEN ? 50_000 : 0;
		for (let m = OPEN; m < Math.min(min, AM_CLOSE); m++) v += rate(m);
		if (min >= PM_OPEN) v += 20_000;
		for (let m = PM_OPEN; m < Math.min(min, CLOSE - 5); m++) v += rate(m);
		if (min >= CLOSE) v += 60_000;
		return v;
	};
	const DAY_TOTAL = synthCum(CLOSE);
	const pad2 = (n: number) => String(n).padStart(2, "0");
	const hhmm = (min: number) =>
		`${pad2(Math.floor(min / 60))}:${pad2(min % 60)}`;
	const SNAP_TIMES = [
		...Array.from({ length: 30 }, (_, i) => OPEN + i * 5),
		AM_CLOSE,
		...Array.from({ length: 36 }, (_, i) => PM_OPEN + i * 5),
		CLOSE,
	];
	const daySnapshots = (
		date: string,
		{ scale = 1, until = CLOSE, every = 1 } = {},
	): PriceSnapshot[] =>
		SNAP_TIMES.filter((t, i) => t <= until && i % every === 0).map((t) => ({
			slot: `${date}T${hhmm(t)}`,
			quote_time: `${date}T${hhmm(t)}+09:00`,
			volume: Math.round(synthCum(t) * scale),
		}));

	describe("volumeExclusionDays", () => {
		it("決算と翌営業日・SQ・リバランス・当銘柄の指数入替・権利付最終日と権利落ち日・外れ値を除く", () => {
			expect(
				volumeExclusionDays({ ...base, today: TODAY, dailyDesc: eventDaily }),
			).toEqual([
				{ date: "2026-08-31", reason: "index_rebalance" }, // MSCI四半期
				{ date: "2026-09-11", reason: "sq" },
				{ date: "2026-09-18", reason: "index_rebalance" }, // FTSE/Russell
				{ date: "2026-09-28", reason: "ex_dividend" }, // 9月末の権利付最終日
				{ date: "2026-09-29", reason: "ex_dividend" }, // 権利落ち日
				{ date: "2026-10-01", reason: "index_rebalance" }, // 日経225定期入替
				{ date: "2026-10-09", reason: "sq" },
				{ date: "2026-10-15", reason: "index_change" },
				{ date: "2026-10-30", reason: "index_rebalance" }, // TOPIX定期見直し
				{ date: "2026-11-10", reason: "earnings" },
				{ date: "2026-11-11", reason: "earnings" }, // 決算翌日
				{ date: "2026-11-13", reason: "sq" },
				{ date: OUTLIER_DAY, reason: "outlier" },
				{ date: "2026-11-30", reason: "index_rebalance" }, // MSCI半期
			]);
		});
		it("権利確定日が休場なら前営業日から数える (2027.06 期 → 12月末は 12-30 確定、12-28・12-29)", () => {
			const out = volumeExclusionDays({
				...base,
				quarters: [],
				macroRows: [],
				forecastPeriod: "2027.06",
				today: "2027-01-08",
				dailyDesc: [],
			});
			expect(out.filter((e) => e.reason === "ex_dividend")).toEqual([
				{ date: "2026-12-28", reason: "ex_dividend" },
				{ date: "2026-12-29", reason: "ex_dividend" },
			]);
		});
	});

	describe("normalAvgVolume", () => {
		it("除外日を飛ばした直近 20 日で平均する", () => {
			const excluded = volumeExclusionDays({
				...base,
				today: TODAY,
				dailyDesc: eventDaily,
			});
			expect(normalAvgVolume(eventDaily, excluded)).toMatchObject({
				avg_volume: NORMAL,
				days: 20,
				from: "2026-10-22",
				to: "2026-11-27",
			});
		});
		it("平常日が 10 日未満なら avg_volume は null", () => {
			const nine = tseDays("2026-11-16", "2026-11-27").map((date) => ({
				date,
				volume: NORMAL,
			}));
			expect(normalAvgVolume(nine, []).avg_volume).toBeNull();
			expect(
				normalAvgVolume([...nine, { date: "2026-11-12", volume: NORMAL }], [])
					.avg_volume,
			).toBe(NORMAL);
		});
	});

	describe("buildVolumePace", () => {
		const flatDaily = dailyOf(() => DAY_TOTAL);
		const normalDates = (): string[] =>
			normalAvgVolume(
				flatDaily,
				volumeExclusionDays({ ...base, today: TODAY, dailyDesc: flatDaily }),
			).dates;
		const snaps = (
			days: string[],
			opt: Parameters<typeof daySnapshots>[1] = {},
		) => days.flatMap((d) => daySnapshots(d, opt));
		const build = (over: Partial<VolumePaceInput> = {}) =>
			buildVolumePace({
				...base,
				now: `${TODAY}T10:30`,
				dailyDesc: flatDaily,
				snapshots: snaps(normalDates()),
				...over,
			});

		it("excluded にイベントの日と理由が並び、avg_volume はそれらを除いた平均になる", () => {
			const out = build({ dailyDesc: eventDaily, snapshots: [] });
			expect(out.status).toBe("ok");
			expect(out.excluded).toContainEqual({
				date: "2026-11-11",
				reason: "earnings",
			});
			expect(out.excluded).toContainEqual({ date: "2026-11-13", reason: "sq" });
			expect(out.avg_volume).toBe(NORMAL);
			expect(out.basis_days).toBe(20);
		});

		it("当日の日足は平均に入れない", () => {
			const withToday = [{ date: TODAY, volume: 50 * NORMAL }, ...eventDaily];
			expect(build({ dailyDesc: withToday, snapshots: [] }).avg_volume).toBe(
				NORMAL,
			);
		});

		it("平常日が足りなければ insufficient", () => {
			const out = build({
				dailyDesc: tseDays("2026-11-16", "2026-11-27").map((date) => ({
					date,
					volume: NORMAL,
				})),
			});
			expect(out).toMatchObject({
				status: "insufficient",
				avg_volume: null,
				basis_days: 9,
				profile: null,
				bands: [],
				per_sec_now: null,
				pace_x: null,
				per_sec_today: null,
				current_band: { from: "10:00", to: "11:00" },
			});
		});

		it("スナップショットのそろった日が 5 日未満なら立会時間に比例した flat になる", () => {
			const days = normalDates();
			const out = build({
				snapshots: [
					...snaps(days.slice(0, 4)),
					// 5 分枠が 8 割に届かない日は数えない。
					...snaps(days.slice(4), { every: 2 }),
				],
			});
			expect(out.profile).toBe("flat");
			expect(out.profile_days).toBe(0);
			const perSec = Math.floor(DAY_TOTAL / (SESSION_MIN * 60));
			for (const b of out.bands.slice(0, -1)) expect(b.per_sec).toBe(perSec);
			expect(out.bands[0].share_pct).toBe(4.5);
			expect(out.bands[out.bands.length - 1]).toEqual({
				from: "15:25",
				to: "15:30",
				share_pct: 1.5,
				per_sec: null,
			});
		});

		it("引けのスナップショットが無い日は重みに使わない", () => {
			const days = normalDates();
			const out = build({
				snapshots: [
					...snaps(days.slice(0, 4)),
					...snaps(days.slice(4), { until: CLOSE - 5 }),
				],
			});
			expect(out.profile).toBe("flat");
		});

		it("寄りと引け前に厚い日では、寄りの per_sec が昼より大きい", () => {
			const out = build();
			expect(out.profile).toBe("intraday");
			expect(out.profile_days).toBe(20);
			const at = (from: string) =>
				out.bands.find((b) => b.from === from) as VolumeBand;
			const perSec = (from: string) => at(from).per_sec as number;
			expect(perSec("09:00")).toBeGreaterThan(perSec("12:30"));
			expect(perSec("09:00")).toBeGreaterThan(perSec("11:00"));
			expect(perSec("14:30")).toBeGreaterThan(perSec("13:00"));
			// 寄りの帯 = 寄りの板寄せ 5 万 + 15 分 × 8000。
			expect(at("09:00").per_sec).toBe(Math.floor(170_000 / 900));
			expect(at("15:25")).toMatchObject({ per_sec: null });
			expect(at("15:25").share_pct).toBe(
				Math.round((60_000 / DAY_TOTAL) * 1000) / 10,
			);
			const sharePct = out.bands.reduce((a, b) => a + b.share_pct, 0);
			expect(sharePct).toBeCloseTo(100, 0);
		});

		it("quote_time が無いスナップショットは slot を UTC として読む", () => {
			const utcSnaps = snaps(normalDates()).map((s) => {
				const c = jstClock(s.quote_time as string) as JstNow;
				const utcMin = clockMin(c) - 9 * 60;
				return { slot: `${c.date}T${hhmm(utcMin)}`, volume: s.volume };
			});
			expect(build({ snapshots: utcSnaps }).bands).toEqual(build().bands);
		});

		it("同じ入力を 2 回渡すと同じ結果になる", () => {
			const input: VolumePaceInput = {
				...base,
				now: `${TODAY}T10:30`,
				dailyDesc: eventDaily,
				snapshots: [
					...snaps(normalDates()),
					...daySnapshots(TODAY, { scale: 2, until: hmToMin("10:30") }),
				],
			};
			expect(buildVolumePace(input)).toEqual(buildVolumePace(input));
		});

		it("寄り直後は pace_x が null", () => {
			const out = build({
				now: `${TODAY}T09:05`,
				snapshots: [
					...snaps(normalDates()),
					...daySnapshots(TODAY, { scale: 2, until: hmToMin("09:05") }),
				],
			});
			expect(out.current_band).toEqual({ from: "09:00", to: "09:15" });
			expect(out.per_sec_now).not.toBeNull();
			expect(out.pace_x).toBeNull();
			expect(out.per_sec_today).toBeNull();
		});

		it("ザラ場中は平常日の同じ時刻までの累積割合で 1 日換算した倍率を出す", () => {
			const out = build({
				snapshots: [
					...snaps(normalDates()),
					...daySnapshots(TODAY, { scale: 2, until: hmToMin("10:30") }),
				],
			});
			expect(out.current_band).toEqual({ from: "10:00", to: "11:00" });
			expect(out.pace_x).toBe(2);
			expect(out.per_sec_today).toBe((out.per_sec_now as number) * 2);
		});

		it("今の時間帯: 寄り前・引け後・休場日は寄り、昼休みは後場の寄り、15:25 以降は引けの板寄せ", () => {
			const band = (now: string) => build({ now }).current_band.from;
			expect(band(`${TODAY}T08:30`)).toBe("09:00");
			expect(band(`${TODAY}T15:45`)).toBe("09:00");
			expect(band("2026-12-05T10:00")).toBe("09:00"); // 土曜
			expect(band("2026-11-23T10:00")).toBe("09:00"); // 勤労感謝の日
			expect(band(`${TODAY}T12:00`)).toBe("12:30");
			expect(band(`${TODAY}T11:29`)).toBe("11:00");
			expect(band("2026-12-01T05:00:00Z")).toBe("13:00"); // JST 14:00
			const closing = build({ now: `${TODAY}T15:27` });
			expect(closing.current_band).toEqual({ from: "15:25", to: "15:30" });
			expect(closing.per_sec_now).toBeNull();
			expect(closing.per_sec_today).toBeNull();
		});

		it("寄り前と昼休みは pace_x を出さない", () => {
			const snapshots = [
				...snaps(normalDates()),
				...daySnapshots(TODAY, { scale: 2, until: AM_CLOSE }),
			];
			expect(build({ now: `${TODAY}T08:30`, snapshots }).pace_x).toBeNull();
			expect(build({ now: `${TODAY}T12:00`, snapshots }).pace_x).toBeNull();
		});

		it("now が日時として読めなければ RangeError", () => {
			expect(() => build({ now: "not-a-date" })).toThrow(RangeError);
		});
	});
}
