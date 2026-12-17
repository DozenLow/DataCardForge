/**
 * Column units v1 — registry, suffix resolver and signature hash.
 *
 * A unit is a **parsed annotation** of a column, never a value transform: this module only
 * answers "which unit does this header name, and is that answer certain?". Nothing here
 * multiplies a stored number; `docs/decisions/2026-11-18-units-v1.md` is the contract.
 *
 * Three states, tried in this order:
 *   recognized — the registry knows the token and there is exactly one reading;
 *   ambiguous  — the token collides (single ASCII letter, `ms`/`mm`/`mw`/`ph`) and a human
 *                must confirm it; `candidates` are suggestions, not conclusions;
 *   unknown    — not a unit (`ch_001`, `sensor`, `sample_id`).
 *
 * Deliberate limits (v1, so the resolver never guesses):
 *   - units are found only in the `_`-separated suffix or a trailing bracket — never by
 *     treating the whole header as a unit;
 *   - composite units (`kwh_m2`, `ugm3`, `mm_s`) are table entries, not parsed from a
 *     grammar;
 *   - `°C`/`°F`/`pH`/`dB`/`HRC`/`au` are recognised as labels but are not convertible
 *     (`scalar: false`) — no affine/log/empirical algebra in v1.
 */

type UnitState = 'recognized' | 'ambiguous' | 'unknown';

export interface UnitCandidate {
  /** Canonical display spelling, e.g. `mm`, `mM`, `°C`. */
  readonly unit: string;
  /** Dimension id (`length`, `pressure`, …); `null` when the unit is not convertible. */
  readonly dimension: string | null;
  /** Multiplier to the dimension's base unit; `null` when the unit is not convertible. */
  readonly factor: number | null;
  /** False for affine/log/empirical/opaque units — label only, never converted. */
  readonly scalar: boolean;
}

export interface UnitResolution {
  readonly state: UnitState;
  /** Canonical unit when recognised, else `''`. */
  readonly unit: string;
  /** Raw token the resolver matched (empty for `unknown`). */
  readonly token: string;
  /** Where the token sits inside the annotation (used when rewriting the suffix later). */
  readonly span: { readonly start: number; readonly end: number } | null;
  /** Suggestions for an ambiguous token in resolver order; empty otherwise. Not a ranking. */
  readonly candidates: readonly UnitCandidate[];
  readonly scalar: boolean;
  readonly dimension: string | null;
  readonly factor: number | null;
  /**
   * Why the resolver asked instead of answering (UI hint only): `compound` — a dropped
   * multi-token run (`ug_mL`) with the two readings offered; `conflict` — the suffix and
   * the bracket state two different units. Absent for ordinary token collisions.
   */
  readonly hint?: 'compound' | 'conflict';
}

interface Entry extends UnitCandidate {
  /** Spellings accepted verbatim; case folding covers the rest. */
  readonly spellings: readonly string[];
}

/** Micro sign U+00B5 and Greek mu U+03BC are the same prefix in practice. */
function normalizeToken(raw: string): string {
  return raw.trim().replace(/\u03bc/g, '\u00b5');
}


/**
 * Case fold for unit tokens — ASCII letters only, matching the C++ resolver's `foldAscii`.
 *
 * JS `toLowerCase` also folds non-ASCII (Ω -> ω, Greek capitals -> Greek smalls), which the
 * C++ bytes-level resolver does not do; that divergence would make the two tiers disagree on
 * headers such as `Impedance_ω` or `x_µΕ`. Unit symbols are case-significant outside ASCII
 * (Ω, µε), so both tiers fold only A–Z and require every other character to match exactly.
 */
function foldCase(raw: string): string {
  return raw.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/** Exported so group matching compares tokens the same way the resolver normalises them. */
export function normalizeUnitToken(raw: string): string {
  return normalizeToken(raw);
}

const PREFIX_FACTOR: ReadonlyMap<string, number> = new Map([
  ['n', 1e-9],
  ['µ', 1e-6],
  ['m', 1e-3],
  ['c', 1e-2],
  ['d', 1e-1],
  ['h', 1e2],
  ['k', 1e3],
  ['M', 1e6],
  ['G', 1e9],
]);

interface BaseDef {
  readonly symbol: string;
  readonly dimension: string;
  readonly factor: number;
  /** Prefixes this base is normally written with — curated, so `mV` exists but `MV` does not. */
  readonly prefixes: readonly string[];
}

const BASES: readonly BaseDef[] = [
  { symbol: 'm', dimension: 'length', factor: 1, prefixes: ['n', 'µ', 'm', 'c', 'k', 'M'] },
  { symbol: 'g', dimension: 'mass', factor: 1e-3, prefixes: ['µ', 'm', 'k', 'n'] },
  { symbol: 's', dimension: 'time', factor: 1, prefixes: ['n', 'µ', 'm', 'k', 'M'] },
  { symbol: 'A', dimension: 'current', factor: 1, prefixes: ['µ', 'm', 'k'] },
  { symbol: 'V', dimension: 'voltage', factor: 1, prefixes: ['µ', 'm', 'k'] },
  { symbol: 'W', dimension: 'power', factor: 1, prefixes: ['µ', 'm', 'k', 'M', 'G'] },
  { symbol: 'J', dimension: 'energy', factor: 1, prefixes: ['m', 'k', 'M', 'G'] },
  { symbol: 'N', dimension: 'force', factor: 1, prefixes: ['µ', 'm', 'k', 'M'] },
  { symbol: 'Pa', dimension: 'pressure', factor: 1, prefixes: ['m', 'h', 'k', 'M', 'G'] },
  { symbol: 'Hz', dimension: 'frequency', factor: 1, prefixes: ['m', 'k', 'M', 'G'] },
  { symbol: 'L', dimension: 'volume', factor: 1e-3, prefixes: ['µ', 'm', 'd'] },
  { symbol: 'mol', dimension: 'amount', factor: 1, prefixes: ['n', 'µ', 'm'] },
  { symbol: 'K', dimension: 'temperature_absolute', factor: 1, prefixes: ['m'] },
  { symbol: 'bar', dimension: 'pressure', factor: 1e5, prefixes: ['m'] },
];

const entries: Entry[] = [];

function register(entry: Entry): void {
  entries.push(entry);
}

for (const base of BASES) {
  register({
    unit: base.symbol,
    dimension: base.dimension,
    factor: base.factor,
    scalar: true,
    spellings: [base.symbol],
  });
  for (const prefix of base.prefixes) {
    const multiplier = PREFIX_FACTOR.get(prefix);
    if (multiplier === undefined) continue;
    const unit = `${prefix}${base.symbol}`;
    const spellings = [unit];
    // `um` is how half of the world types `µm`; both must resolve to the same entry.
    if (prefix === 'µ') spellings.push(`u${base.symbol}`);
    register({
      unit,
      dimension: base.dimension,
      factor: base.factor * multiplier,
      scalar: true,
      spellings,
    });
  }
}

// ── Composite / non-prefix units (table entries, no grammar) ─────────────────────────

interface ExtraDef {
  readonly unit: string;
  readonly dimension: string | null;
  readonly factor: number | null;
  readonly scalar: boolean;
  readonly spellings: readonly string[];
}

const EXTRAS: readonly ExtraDef[] = [
  { unit: 'min', dimension: 'time', factor: 60, scalar: true, spellings: ['min'] },
  { unit: 'h', dimension: 'time', factor: 3600, scalar: true, spellings: ['h'] },
  { unit: 'd', dimension: 'time', factor: 86400, scalar: true, spellings: ['d'] },
  { unit: 'rpm', dimension: 'frequency', factor: 1 / 60, scalar: true, spellings: ['rpm', 'r/min'] },
  {
    unit: 'L/min',
    dimension: 'flow',
    factor: 1e-3 / 60,
    scalar: true,
    spellings: ['L/min', 'L_min', 'lpm'],
  },
  {
    unit: 'm/s',
    dimension: 'velocity',
    factor: 1,
    scalar: true,
    spellings: ['m/s', 'm_s', 'ms'],
  },
  {
    unit: 'mm/s',
    dimension: 'velocity',
    factor: 1e-3,
    scalar: true,
    spellings: ['mm/s', 'mm_s'],
  },
  {
    unit: 'km/h',
    dimension: 'velocity',
    factor: 1 / 3.6,
    scalar: true,
    spellings: ['km/h', 'km_h', 'kmh'],
  },
  { unit: 'N·m', dimension: 'torque', factor: 1, scalar: true, spellings: ['N·m', 'N_m', 'Nm'] },
  { unit: 'A·h', dimension: 'charge', factor: 3600, scalar: true, spellings: ['A·h', 'Ah', 'AH'] },
  { unit: 'mAh', dimension: 'charge', factor: 3.6, scalar: true, spellings: ['mAh', 'mah'] },
  { unit: 'kWh', dimension: 'energy', factor: 3.6e6, scalar: true, spellings: ['kWh'] },
  {
    unit: 'kWh/m²',
    dimension: 'energy_per_area',
    factor: 3.6e6,
    scalar: true,
    spellings: ['kWh/m²', 'kWh_m2', 'kwh_m2'],
  },
  {
    unit: 'W/m²',
    dimension: 'power_per_area',
    factor: 1,
    scalar: true,
    spellings: ['W/m²', 'W_m2', 'wm2'],
  },
  {
    unit: 'mg/L',
    dimension: 'mass_concentration',
    factor: 1e-3,
    scalar: true,
    spellings: ['mg/L', 'mg_l'],
  },
  {
    unit: 'µg/mL',
    dimension: 'mass_concentration',
    factor: 1e-3,
    scalar: true,
    spellings: ['µg/mL', 'ug/mL', 'ug_ml'],
  },
  {
    unit: 'µg/m³',
    dimension: 'mass_concentration',
    factor: 1e-9,
    scalar: true,
    spellings: ['µg/m³', 'ug/m3', 'ugm3'],
  },
  {
    unit: 'µmol/min',
    dimension: 'molar_flow',
    factor: 1e-6 / 60,
    scalar: true,
    spellings: ['µmol/min', 'umol_min'],
  },
  { unit: 'mM', dimension: 'molar_concentration', factor: 1, scalar: true, spellings: ['mM'] },
  { unit: 'pct', dimension: 'ratio', factor: 1e-2, scalar: true, spellings: ['pct', '%'] },
  { unit: 'ppm', dimension: 'ratio', factor: 1e-6, scalar: true, spellings: ['ppm'] },
  { unit: 'ppb', dimension: 'ratio', factor: 1e-9, scalar: true, spellings: ['ppb'] },
  { unit: 'µε', dimension: 'strain', factor: 1e-6, scalar: true, spellings: ['µε', 'ue'] },
  { unit: 'kUSD', dimension: 'currency_usd', factor: 1e3, scalar: true, spellings: ['kUSD', 'kusd'] },
  // Opaque: readable label, no conversion, no algebra.
  { unit: 'AU', dimension: null, factor: null, scalar: false, spellings: ['AU', 'au'] },
  { unit: 'mAU', dimension: null, factor: null, scalar: false, spellings: ['mAU', 'mau'] },
  {
    unit: 'mAU·s',
    dimension: null,
    factor: null,
    scalar: false,
    spellings: ['mAU·s', 'mAU_s', 'mau·s', 'mau_s'],
  },
  { unit: 'Ω', dimension: 'resistance', factor: 1, scalar: true, spellings: ['Ω', 'ohm'] },
  { unit: 'kΩ', dimension: 'resistance', factor: 1e3, scalar: true, spellings: ['kΩ', 'kohm'] },
  // Non-scalar: affine / logarithmic / empirical scales — the v1 decision keeps them as labels.
  {
    unit: '°C',
    dimension: null,
    factor: null,
    scalar: false,
    spellings: ['℃', '°C', '°c', 'c', 'C', 'degC', 'degc'],
  },
  {
    unit: '°F',
    dimension: null,
    factor: null,
    scalar: false,
    spellings: ['℉', '°F', '°f', 'degF', 'degf'],
  },
  { unit: 'pH', dimension: null, factor: null, scalar: false, spellings: ['pH', 'ph'] },
  { unit: 'dB', dimension: null, factor: null, scalar: false, spellings: ['dB', 'db'] },
  { unit: 'dBm', dimension: null, factor: null, scalar: false, spellings: ['dBm', 'dbm'] },
  { unit: 'HRC', dimension: null, factor: null, scalar: false, spellings: ['HRC', 'hrc'] },
  { unit: 'HV', dimension: null, factor: null, scalar: false, spellings: ['HV', 'hv'] },
  { unit: 'HB', dimension: null, factor: null, scalar: false, spellings: ['HB', 'hb'] },
];

for (const extra of EXTRAS) {
  register({
    unit: extra.unit,
    dimension: extra.dimension,
    factor: extra.factor,
    scalar: extra.scalar,
    spellings: extra.spellings,
  });
}

// Dimensionless unity (`[1]`, `[-]`, `1` inside a unit expression). It has no suffix
// spelling on purpose: a trailing `_1` is a column counter, never a unit (v1 rule).
const DIMENSIONLESS: Entry = {
  unit: '1',
  dimension: 'dimensionless',
  factor: 1,
  scalar: true,
  spellings: [],
};
entries.push(DIMENSIONLESS);

const EXACT: ReadonlyMap<string, Entry> = (() => {
  const map = new Map<string, Entry>();
  for (const entry of entries) {
    for (const spelling of entry.spellings) {
      if (!map.has(spelling)) map.set(spelling, entry);
    }
  }
  return map;
})();

const FOLDED: ReadonlyMap<string, readonly Entry[]> = (() => {
  const map = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const spelling of entry.spellings) {
      const key = foldCase(spelling);
      const bucket = map.get(key);
      if (!bucket) map.set(key, [entry]);
      else if (!bucket.includes(entry)) bucket.push(entry);
    }
  }
  return map;
})();

const BY_UNIT: ReadonlyMap<string, Entry> = (() => {
  const map = new Map<string, Entry>();
  for (const entry of entries) {
    if (!map.has(entry.unit)) map.set(entry.unit, entry);
  }
  return map;
})();

function candidateOf(entry: Entry): UnitCandidate {
  return {
    unit: entry.unit,
    dimension: entry.dimension,
    factor: entry.factor,
    scalar: entry.scalar,
  };
}

/**
 * Tokens whose one spelling has two readings. They are ambiguous even when the exact
 * spelling would resolve, because the collision is semantic (`time_ms` vs `wind_ms`).
 */
const AMBIGUOUS_TOKENS: ReadonlyMap<string, readonly string[]> = new Map([
  ['ms', ['ms', 'm/s']],
  ['mm', ['mm', 'mM']],
  ['mw', ['mW', 'MW']],
  ['ph', ['pH']],
]);

/** Header suffixes that are never units (`batch_no`, `sample_id`, `line_a_units`). */
const STOP_TOKENS: ReadonlySet<string> = new Set([
  'id',
  'no',
  'num',
  'nr',
  'index',
  'idx',
  'unit',
  'units',
  'qty',
  'count',
]);

/** Single ASCII letters are index/group names far more often than units (`sensor_a`). */
const SINGLE_LETTER = /^[A-Za-z]$/;

/** `001`, `1.5` — a column counter, not a unit. */
const NUMERIC = /^\d+(?:[.,]\d+)?$/;

const BRACKET_SUFFIX = /[(（[［【]\s*([^()（）[\]［］【】]+?)\s*[)）\]］】]\s*$/;

interface Suffix {
  readonly token: string;
  readonly start: number;
  readonly end: number;
}

// ── Composite unit expressions (decision 2026-12-17) ──────────────────────────────────
//
// An author may write an operator in a unit slot: `浓度_[ug/mL]`, `Conc_ug/mL`,
// `Accel_m/s2`, `面积_m^2`. Operators are the only way to state multiply/divide, because
// `_` is a word boundary and was historically used for BOTH (`m_s` = m/s, `N_m` = N·m), so
// a resolver that reads `_` as an operator is a coin flip. See the decision record for the
// grammar; the two rules that are easy to get wrong:
//   · the spelling fold that maps operators to `_` is only for legacy runs — an expression
//     run is parsed by its operators, never folded (`m·s` must not become `m_s` → m/s);
//   · folded collisions (mm, ms, ph) remain ambiguous inside expressions; single ASCII
//     letters do NOT (position is evidence there: `m/s` means metre per second).
const SUPERSCRIPT_TO_ASCII: Readonly<Record<string, string>> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
  '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁻': '-', '⁺': '+',
};

const SUPERSCRIPT_CHARS = new Set(Object.keys(SUPERSCRIPT_TO_ASCII));

/** Characters that mark a run as an expression (rather than a legacy `_` spelling). */
const EXPRESSION_MARKERS = /[/·*×^⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺]/;

/**
 * Spelling fold for LEGACY runs only: maps the ways people type the same unit spelling
 * onto one key (`mg·L⁻¹`, `mg/L`, `mg_l` → `mg_l`; `µg/m³`, `ug/m3`, `ug_m3` → `ug_m3`).
 * Never applied to a run with an operator: `m·s` would fold into `m_s`, which is the
 * registered division `m/s` — the exact silent wrong reading this grammar exists to stop.
 */
function foldKey(raw: string): string {
  let folded = raw.replace(/\s+/g, '').replace(/\u03bc/g, '\u00b5');
  folded = [...folded].map((ch) => SUPERSCRIPT_TO_ASCII[ch] ?? ch).join('');
  folded = folded.replace(/\^/g, '').replace(/[·*×/]/g, '_');
  return foldCase(folded);
}

/** Folded-key bucket index, built from every registered spelling (legacy lookup only). */
let keyedIndexCache: ReadonlyMap<string, readonly Entry[]> | null = null;
function keyedIndex(): ReadonlyMap<string, readonly Entry[]> {
  if (keyedIndexCache) return keyedIndexCache;
  const map = new Map<string, Entry[]>();
  for (const entry of entries) {
    for (const spelling of entry.spellings) {
      const key = foldKey(spelling);
      if (key === '') continue;
      const bucket = map.get(key);
      if (!bucket) map.set(key, [entry]);
      else if (!bucket.includes(entry)) bucket.push(entry);
    }
  }
  keyedIndexCache = map;
  return map;
}

interface ParsedFactor {
  readonly entry: Entry;
  readonly exponent: number;
}

interface ParsedUnitExpression {
  /** Factors in written order; denominator factors already carry negative exponents. */
  readonly factors: readonly ParsedFactor[];
  /** How many factors were written after `/` (they are the trailing factors). */
  readonly denominatorCount: number;
  readonly usedDivision: boolean;
}

type ExpressionParse =
  | { readonly kind: 'ok'; readonly expression: ParsedUnitExpression }
  | { readonly kind: 'ambiguous'; readonly entries: readonly Entry[] }
  | { readonly kind: 'invalid' };

type AtomOutcome =
  | { readonly kind: 'entry'; readonly entry: Entry }
  | { readonly kind: 'ambiguous'; readonly entries: readonly Entry[] }
  | { readonly kind: 'none' };

function exponentSuffix(exponent: number): string {
  if (exponent === 1) return '';
  if (exponent === 2) return '²';
  if (exponent === 3) return '³';
  if (exponent === -1) return '⁻¹';
  if (exponent === -2) return '⁻²';
  if (exponent === -3) return '⁻³';
  return `^${exponent}`;
}

/** Split a trailing superscript run (`m⁻¹`, `s²`) off an atom. */
function superscriptExponent(token: string): { base: string; exponent: number } | null {
  let index = token.length;
  while (index > 0 && SUPERSCRIPT_CHARS.has(token[index - 1])) index -= 1;
  if (index === token.length) return null;
  let digits = '';
  for (const ch of token.slice(index)) digits += SUPERSCRIPT_TO_ASCII[ch];
  if (!/^[+-]?\d+$/.test(digits)) return null;
  return { base: token.slice(0, index), exponent: Number(digits) };
}

/** Split `m^2`, `s^-1`, `m^+2` off an atom. */
function caretExponent(token: string): { base: string; exponent: number } | null {
  const match = /^(.*?)\^([+-]?\d+)$/.exec(token);
  if (!match) return null;
  return { base: match[1], exponent: Number(match[2]) };
}

/** Split a bare trailing integer (`m2`) — allowed only inside an expression. */
function bareExponent(token: string): { base: string; exponent: number } | null {
  const match = /^(.*?)(\d+)$/.exec(token);
  if (!match || match[1] === '') return null;
  return { base: match[1], exponent: Number(match[2]) };
}

/**
 * Resolve one atom INSIDE a unit expression.
 *
 * Position is the evidence here, so the single-letter-ambiguity rule of suffix tokens does
 * not apply (`m/s` is metre per second). Semantic collisions (`ms`, `mm`, `mw`, `ph`) stay
 * ambiguous, and exact spelling wins over case folding (`Nm` ≠ `nm`).
 */
function resolveExpressionAtom(token: string): AtomOutcome {
  if (token === '1' || token === '-' || token === '–' || token === '—') {
    return { kind: 'entry', entry: DIMENSIONLESS };
  }
  const normalized = normalizeToken(token);
  const override = AMBIGUOUS_TOKENS.get(foldCase(normalized));
  if (override) {
    const found: Entry[] = [];
    for (const unit of override) {
      const entry = BY_UNIT.get(unit);
      if (entry) found.push(entry);
    }
    return { kind: 'ambiguous', entries: found };
  }
  const exact = EXACT.get(normalized);
  if (exact) return { kind: 'entry', entry: exact };
  const folded = FOLDED.get(foldCase(normalized)) ?? [];
  if (folded.length === 1) return { kind: 'entry', entry: folded[0] };
  if (folded.length > 1) return { kind: 'ambiguous', entries: folded };
  return { kind: 'none' };
}

type FactorParse =
  | { readonly entry: Entry; readonly exponent: number }
  | { readonly ambiguous: readonly Entry[] }
  | null;

function parseExpressionFactor(token: string): FactorParse {
  if (token === '') return null;
  let base = token;
  let exponent = 1;
  if (token === '1' || token === '-' || token === '–' || token === '—') {
    // handled by resolveExpressionAtom below with exponent 1
  } else {
    const sup = superscriptExponent(token);
    const caret = sup ? null : caretExponent(token);
    const bare = sup || caret ? null : bareExponent(token);
    const split = sup ?? caret ?? bare;
    if (split) {
      base = split.base;
      exponent = split.exponent;
    }
  }
  if (exponent === 0) return null;
  const atom = resolveExpressionAtom(base);
  if (atom.kind === 'none') return null;
  if (atom.kind === 'ambiguous') return { ambiguous: atom.entries };
  return { entry: atom.entry, exponent };
}

type SideParse =
  | { readonly factors: Array<{ entry: Entry; exponent: number }> }
  | { readonly ambiguous: readonly Entry[] }
  | null;

function parseExpressionSide(side: string): SideParse {
  if (side === '') return null;
  const tokens = side.split(/[·*×]/);
  if (tokens.some((token) => token === '')) return null;
  const factors: Array<{ entry: Entry; exponent: number }> = [];
  for (const token of tokens) {
    const factor = parseExpressionFactor(token);
    if (factor === null) return null;
    if ('ambiguous' in factor) return { ambiguous: factor.ambiguous };
    factors.push(factor);
  }
  return { factors };
}

function parseUnitExpression(input: string): ExpressionParse {
  const text = input.replace(/\s+/g, '');
  if (text === '') return { kind: 'invalid' };
  const sides = text.split('/');
  if (sides.length > 2) return { kind: 'invalid' };
  const numerator = parseExpressionSide(sides[0]);
  if (numerator === null) return { kind: 'invalid' };
  if ('ambiguous' in numerator) return { kind: 'ambiguous', entries: numerator.ambiguous };
  const factors: Array<{ entry: Entry; exponent: number }> = numerator.factors.map((f) => ({
    entry: f.entry,
    exponent: f.exponent,
  }));
  let denominatorCount = 0;
  if (sides.length === 2) {
    const denominator = parseExpressionSide(sides[1]);
    if (denominator === null) return { kind: 'invalid' };
    if ('ambiguous' in denominator) return { kind: 'ambiguous', entries: denominator.ambiguous };
    denominatorCount = denominator.factors.length;
    for (const factor of denominator.factors) {
      factors.push({ entry: factor.entry, exponent: -factor.exponent });
    }
  }
  return {
    kind: 'ok',
    expression: {
      factors,
      denominatorCount,
      usedDivision: sides.length === 2,
    },
  };
}

/**
 * Deterministic canonical printing. A division by one factor prints `A/B²`; explicit
 * negative exponents in a product stay `m·s⁻²`; more than one denominator factor prints
 * `W·m⁻¹·K⁻¹` (no brackets). The AST of `m/s²` and `m·s⁻²` differs only in how it was
 * written, and so does its print — but each AST has exactly one string.
 */
function printExpression(expression: ParsedUnitExpression): string {
  const { factors, denominatorCount, usedDivision } = expression;
  if (usedDivision && denominatorCount === 1) {
    const denominator = factors[factors.length - 1];
    if (denominator.exponent < 0) {
      const top =
        factors
          .slice(0, factors.length - 1)
          .map((factor) => `${factor.entry.unit}${exponentSuffix(factor.exponent)}`)
          .join('·') || '1';
      return `${top}/${denominator.entry.unit}${exponentSuffix(-denominator.exponent)}`;
    }
  }
  return (
    factors
      .map((factor) => `${factor.entry.unit}${exponentSuffix(factor.exponent)}`)
      .join('·') || '1'
  );
}

/** Order- and division-insensitive key for comparing an AST with registered rows. */
function expressionKey(factors: readonly ParsedFactor[]): string {
  const combined = new Map<string, number>();
  for (const factor of factors) {
    if (factor.exponent === 0) continue;
    combined.set(factor.entry.unit, (combined.get(factor.entry.unit) ?? 0) + factor.exponent);
  }
  return [...combined.entries()]
    .filter(([, exponent]) => exponent !== 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([unit, exponent]) => `${unit}:${exponent}`)
    .join('·');
}

/** Register an entry's canonical string in the expression-key space (lazy: parser first). */
let expressionIndexCache: ReadonlyMap<string, Entry> | null = null;
function expressionIndex(): ReadonlyMap<string, Entry> {
  if (expressionIndexCache) return expressionIndexCache;
  const map = new Map<string, Entry>();
  for (const entry of entries) {
    const parsed = parseUnitExpression(entry.unit);
    if (parsed.kind !== 'ok') continue;
    const key = expressionKey(parsed.expression.factors);
    if (key !== '' && !map.has(key)) map.set(key, entry);
  }
  expressionIndexCache = map;
  return map;
}

/** The registry entry for a canonical unit string (or a parsed composite), else null. */
export function candidateByUnit(unit: string): UnitCandidate | null {
  const registered = BY_UNIT.get(unit);
  if (registered) return candidateOf(registered);
  // Only an operator-bearing string is parsed here: a bare spelling such as `um` is not a
  // canonical unit id and must stay unresolvable by this lookup (it is still resolved when
  // it appears in a header by the normal resolver).
  if (!EXPRESSION_MARKERS.test(unit)) return null;
  const parsed = parseUnitExpression(unit);
  if (parsed.kind !== 'ok') return null;
  const key = expressionKey(parsed.expression.factors);
  if (key === '') return candidateOf(DIMENSIONLESS);
  const row = expressionIndex().get(key);
  if (row) return candidateOf(row);
  return { unit: printExpression(parsed.expression), dimension: null, factor: null, scalar: false };
}

/** A candidate for a composite string, preferring the registered row when one matches. */
function compositeCandidate(unit: string): UnitCandidate {
  const resolved = candidateByUnit(unit);
  return resolved ?? { unit, dimension: null, factor: null, scalar: false };
}

function resolveParsedExpression(
  expression: ParsedUnitExpression,
  token: string,
  span: Suffix,
): UnitResolution {
  const key = expressionKey(expression.factors);
  if (key === '') return recognized(DIMENSIONLESS, token, span);
  const row = expressionIndex().get(key);
  if (row) return recognized(row, token, span);
  return {
    state: 'recognized',
    unit: printExpression(expression),
    token,
    span: { start: span.start, end: span.end },
    candidates: [],
    scalar: false,
    dimension: null,
    factor: null,
  };
}

function ambiguousCandidates(
  token: string,
  span: Suffix,
  candidates: readonly UnitCandidate[],
  hint?: 'compound' | 'conflict',
): UnitResolution {
  return {
    state: 'ambiguous',
    unit: '',
    token,
    span: { start: span.start, end: span.end },
    candidates: candidates.map((candidate) => ({ ...candidate })),
    scalar: false,
    dimension: null,
    factor: null,
    ...(hint ? { hint } : {}),
  };
}

function unknown(token: string, span: Suffix | null): UnitResolution {
  return {
    state: 'unknown',
    unit: '',
    token,
    span: span ? { start: span.start, end: span.end } : null,
    candidates: [],
    scalar: false,
    dimension: null,
    factor: null,
  };
}

function ambiguous(
  token: string,
  span: Suffix,
  candidates: readonly Entry[],
  hint?: 'compound' | 'conflict',
): UnitResolution {
  return ambiguousCandidates(token, span, candidates.map(candidateOf), hint);
}

function recognized(entry: Entry, token: string, span: Suffix): UnitResolution {
  return {
    state: 'recognized',
    unit: entry.unit,
    token,
    span: { start: span.start, end: span.end },
    candidates: [],
    scalar: entry.scalar,
    dimension: entry.dimension,
    factor: entry.factor,
  };
}

/** Exact spelling then case-folded spelling — NO operator folding (used by expressions). */
function lookupSpelling(token: string): readonly Entry[] {
  const exact = EXACT.get(token);
  if (exact) return [exact];
  return FOLDED.get(foldCase(token)) ?? [];
}

/** Legacy lookup: exact, case-folded, then the folded-key index (slashes/dots/underscores). */
function lookup(token: string): readonly Entry[] {
  const normalized = normalizeToken(token);
  const exact = EXACT.get(normalized);
  if (exact) return [exact];
  const folded = FOLDED.get(foldCase(normalized)) ?? [];
  if (folded.length > 0) return folded;
  return keyedIndex().get(foldKey(normalized)) ?? [];
}

/** Resolve one legacy token (no operators): exact, folded, semantic override, single letter. */
function resolveLegacyToken(token: string, span: Suffix): UnitResolution | null {
  const normalized = normalizeToken(token);
  if (normalized === '' || NUMERIC.test(normalized) || STOP_TOKENS.has(foldCase(normalized))) {
    return null;
  }
  const override = AMBIGUOUS_TOKENS.get(foldCase(normalized));
  if (override) {
    const candidates: Entry[] = [];
    for (const unit of override) {
      const entry = BY_UNIT.get(unit);
      if (entry) candidates.push(entry);
    }
    return ambiguous(normalized, span, candidates);
  }
  const hits = lookup(normalized);
  if (hits.length === 0) return null;
  if (hits.length > 1) return ambiguous(normalized, span, hits);
  if (SINGLE_LETTER.test(normalized)) return ambiguous(normalized, span, hits);
  return recognized(hits[0], normalized, span);
}

/**
 * Resolve one candidate run. A run with an operator or an explicit exponent is an
 * expression: first try the whole run as a registered spelling (`mm/s`, `N·m`, `ug/mL`),
 * then parse it. Anything else is a legacy `_` run resolved by the registry tables.
 */
function resolveRunToken(run: string, span: Suffix): UnitResolution | null {
  if (run === '') return null;
  if (EXPRESSION_MARKERS.test(run)) {
    const direct = lookupSpelling(normalizeToken(run));
    if (direct.length === 1) return recognized(direct[0], run, span);
    if (direct.length > 1) return ambiguous(run, span, direct);
    const parsed = parseUnitExpression(run);
    if (parsed.kind === 'ambiguous') return ambiguous(run, span, parsed.entries);
    return parsed.kind === 'ok' ? resolveParsedExpression(parsed.expression, run, span) : null;
  }
  return resolveLegacyToken(run, span);
}

/** Split an atom's trailing exponent for the guard's "unit material" test. */
function splitTrailingExponent(part: string): { base: string; exponent: number } {
  const sup = superscriptExponent(part);
  if (sup) return sup;
  const caret = caretExponent(part);
  if (caret) return caret;
  const bare = bareExponent(part);
  if (bare) return bare;
  return { base: part, exponent: 1 };
}

/** Does this header token look like a unit (registered, or prefix + registered atom)? */
function isUnitMaterial(part: string): boolean {
  if (part === '') return false;
  if (NUMERIC.test(part)) return false;
  if (STOP_TOKENS.has(foldCase(part))) return false;
  const { base } = splitTrailingExponent(part);
  if (base === '') return false;
  const normalized = normalizeToken(base);
  if (EXACT.has(normalized) || (FOLDED.get(foldCase(normalized))?.length ?? 0) > 0) return true;
  for (const prefix of ['n', 'µ', 'u', 'm', 'c', 'd', 'h', 'k', 'M', 'G']) {
    if (normalized.startsWith(prefix)) {
      const rest = normalizeToken(normalized.slice(prefix.length));
      if (rest !== '' && (EXACT.has(rest) || (FOLDED.get(foldCase(rest))?.length ?? 0) > 0)) {
        return true;
      }
    }
  }
  return false;
}

/** True when a dropped run holds at least two unit tokens (`ug_mL`, `ng_mL`, `W_mK`). */
function runHasTwoUnitTokens(run: string): boolean {
  let count = 0;
  for (const part of run.split('_')) {
    if (isUnitMaterial(part)) count += 1;
  }
  return count >= 2;
}

/** Canonical text of one part of a dropped run, for the two reading candidates. */
function canonicalGuardPart(part: string): string | null {
  if (!isUnitMaterial(part)) return null;
  const whole = lookup(normalizeToken(part));
  if (whole.length === 1) return whole[0].unit;
  if (whole.length > 1) return normalizeToken(part);
  const { base, exponent } = splitTrailingExponent(part);
  const normalizedBase = normalizeToken(base);
  const hits = lookup(normalizedBase);
  if (hits.length === 1) return `${hits[0].unit}${exponentSuffix(exponent)}`;
  return `${normalizedBase}${exponentSuffix(exponent)}`;
}

/**
 * The two readings a dropped multi-token run supports: all factors multiplied vs. the
 * first divided by the rest. Neither is chosen by the resolver; both are candidates a
 * human can confirm. `_` says nothing about which one the author meant.
 */
function guardCandidates(run: string): UnitCandidate[] {
  const parts = run
    .split('_')
    .map(canonicalGuardPart)
    .filter((part): part is string => part !== null);
  if (parts.length < 2) return [];
  const product = parts.join('·');
  const quotient = `${parts[0]}/${parts.slice(1).join('·')}`;
  // Quotient first: a concentration/rate/conductivity header almost always means the
  // division reading, so the first candidate should be the safe default. Both are still
  // offered; nothing is auto-confirmed.
  return [compositeCandidate(quotient), compositeCandidate(product)];
}

/**
 * The first batch of the units audit: a long run was tried and dropped, and it holds at
 * least two unit tokens — silently falling back to a short suffix (`ug_mL` → `mL`) turns
 * the drop into a confident wrong unit. Say "confirm this" instead.
 */
function guardResolution(run: string, span: Suffix): UnitResolution | null {
  if (!runHasTwoUnitTokens(run)) return null;
  const candidates = guardCandidates(run);
  if (candidates.length < 2) return null;
  return ambiguousCandidates(run, span, candidates, 'compound');
}

/** L4: the last `_` field — a single atom (optionally with an explicit exponent). */
function resolveTailToken(token: string, span: Suffix): UnitResolution | null {
  const normalized = normalizeToken(token);
  if (normalized === '-' || normalized === '–' || normalized === '—') {
    return recognized(DIMENSIONLESS, normalized, span);
  }
  if (EXPRESSION_MARKERS.test(token)) {
    const direct = lookupSpelling(normalized);
    if (direct.length === 1) return recognized(direct[0], normalized, span);
    if (direct.length > 1) return ambiguous(normalized, span, direct);
    const parsed = parseUnitExpression(token);
    if (parsed.kind === 'ambiguous') return ambiguous(normalized, span, parsed.entries);
    return parsed.kind === 'ok' ? resolveParsedExpression(parsed.expression, normalized, span) : null;
  }
  return resolveLegacyToken(token, span);
}

/**
 * Resolve the unit of a column annotation. Never guesses: a colliding token comes back
 * `ambiguous` with its readings, a composite made only of operators is a recognised
 * label-only unit, and a header with no unit slot comes back `unknown`.
 */
export function resolveUnit(annotation: string): UnitResolution {
  const text = annotation.trim();
  if (text === '') return unknown('', null);
  const lead = annotation.length - annotation.trimStart().length;

  let fromBracket: UnitResolution | null = null;
  let head = text;
  const bracket = BRACKET_SUFFIX.exec(text);
  if (bracket) {
    const inner = bracket[1] ?? '';
    const offset = bracket[0].indexOf(inner);
    const base = text.length - bracket[0].length;
    head = text.slice(0, bracket.index).replace(/\s+$/, '');
    if (inner !== '' && offset >= 0) {
      const span: Suffix = {
        token: inner,
        start: lead + base + offset,
        end: lead + base + offset + inner.length,
      };
      // An explicit bracket may be a registered spelling that contains an operator
      // (`[r/min]` → rpm). Consult spellings before composing atoms, exactly like the tail
      // token path, so such an alias is never silently dropped. Semantic collisions
      // (`ms`, `mm`, `mw`, `ph`) must still go through the ambiguity list first: the EXACT
      // spelling map is first-wins, so a direct hit would silently pick one reading.
      const normalizedInner = normalizeToken(inner);
      const direct = AMBIGUOUS_TOKENS.has(foldCase(normalizedInner))
        ? []
        : lookupSpelling(normalizedInner);
      if (direct.length === 1) fromBracket = recognized(direct[0], inner, span);
      else if (direct.length > 1) fromBracket = ambiguous(inner, span, direct);
      else {
        const parsed = parseUnitExpression(inner);
        if (parsed.kind === 'ok') fromBracket = resolveParsedExpression(parsed.expression, inner, span);
        else if (parsed.kind === 'ambiguous') fromBracket = ambiguous(inner, span, parsed.entries);
      }
    }
  }

  const fields: Array<{ text: string; start: number }> = [];
  let fieldStart = 0;
  for (let index = 0; index <= head.length; index += 1) {
    if (index === head.length || head[index] === '_') {
      fields.push({ text: head.slice(fieldStart, index), start: fieldStart });
      fieldStart = index + 1;
    }
  }

  let fromSlot: UnitResolution | null = null;
  let lastDropped: { run: string; span: Suffix } | null = null;
  // Longest run first, down to a run of two fields. A single field is not a slot by
  // itself (kPa/ph stay unknown); it is tried once in L4 below.
  for (let count = fields.length; count >= 2; count -= 1) {
    const from = fields.length - count;
    const run = fields
      .slice(from)
      .map((field) => field.text)
      .join('_');
    const span: Suffix = {
      token: run,
      start: lead + fields[from].start,
      end: lead + head.length,
    };
    const outcome = resolveRunToken(run, span);
    if (outcome) {
      fromSlot = outcome;
      break;
    }
    lastDropped = { run, span };
  }

  // L4: the trailing single field, before the bracket-vs-suffix decision below — a header
  // such as `压力_MPa (bar)` states its suffix in that tail and must be compared with the
  // bracket, not silently outranked by it. The dropped-run guard outranks the tail.
  if (fromSlot === null && fields.length >= 2) {
    const tailField = fields[fields.length - 1];
    if (tailField.text !== '') {
      const span: Suffix = {
        token: tailField.text,
        start: lead + tailField.start,
        end: lead + head.length,
      };
      if (lastDropped) {
        const guard = guardResolution(lastDropped.run, lastDropped.span);
        if (guard) {
          if (!fromBracket) return guard;
          if (fromBracket.state === 'ambiguous') {
            // The bracket itself has several readings; keep the guard's readings too
            // instead of dropping them (the conflict rule must hold for both ambiguous
            // inputs, not only a recognised bracket).
            const reads: UnitCandidate[] = [...guard.candidates];
            for (const candidate of fromBracket.candidates) {
              if (!reads.some((entry) => entry.unit === candidate.unit)) {
                reads.push({ ...candidate });
              }
            }
            return ambiguousCandidates(
              text,
              { token: text, start: lead, end: lead + text.length },
              reads,
              'conflict',
            );
          }
          if (fromBracket.state !== 'recognized') return fromBracket;
          // The bracket names one of the guarded readings → it confirms that reading.
          if (guard.candidates.some((candidate) => candidate.unit === fromBracket.unit)) {
            return fromBracket;
          }
          // The bracket names a unit none of the guarded readings equals. That is two
          // disagreeing statements (decision §4), not permission to prefer the bracket
          // silently: offer the guarded readings and the bracket reading together.
          const reads: UnitCandidate[] = [...guard.candidates];
          reads.push({
            unit: fromBracket.unit,
            dimension: fromBracket.dimension,
            factor: fromBracket.factor,
            scalar: fromBracket.scalar,
          });
          return ambiguousCandidates(
            text,
            { token: text, start: lead, end: lead + text.length },
            reads,
            'conflict',
          );
        }
      }
      const outcome = resolveTailToken(tailField.text, span);
      if (outcome) fromSlot = outcome;
    }
  }

  // Two statements disagree (suffix vs bracket): ask, do not prefer silently.
  if (
    fromBracket &&
    fromSlot &&
    fromBracket.state === 'recognized' &&
    fromSlot.state === 'recognized' &&
    fromBracket.unit !== fromSlot.unit
  ) {
    const reads: UnitCandidate[] = [fromSlot, fromBracket].map((resolution) => ({
      unit: resolution.unit,
      dimension: resolution.dimension,
      factor: resolution.factor,
      scalar: resolution.scalar,
    }));
    return ambiguousCandidates(
      text,
      { token: text, start: lead, end: lead + text.length },
      reads,
      'conflict',
    );
  }
  if (fromBracket) return fromBracket;
  if (fromSlot) return fromSlot;
  return unknown('', null);
}

/** A confirmation stored as "the user says this column has no unit". */
export const NO_UNIT = 'none';

/**
 * Apply a remembered confirmation on top of the parse.
 *
 * `undefined`/`null` means "never confirmed" (the resolver's own answer); `NO_UNIT` means
 * the user explicitly rejected a unit; anything else must name a registry unit — an unknown
 * string falls back to the parse instead of inventing a unit.
 */
export function resolveConfirmed(
  annotation: string,
  confirmed: string | null | undefined,
): UnitResolution {
  const base = resolveUnit(annotation);
  if (confirmed === undefined || confirmed === null) return base;
  if (confirmed === NO_UNIT) {
    return {
      state: 'unknown',
      unit: '',
      token: base.token,
      span: base.span,
      candidates: [],
      scalar: false,
      dimension: null,
      factor: null,
    };
  }
  const candidate = candidateByUnit(confirmed);
  if (!candidate) return base;
  return {
    state: 'recognized',
    unit: candidate.unit,
    token: base.token,
    span: base.span,
    candidates: [],
    scalar: candidate.scalar,
    dimension: candidate.dimension,
    factor: candidate.factor,
  };
}

/**
 * Deterministic key for "this column vector's unit signature".
 *
 * Confirmations are remembered per signature so the same file (and any other matrix with
 * the same headers in the same order) is asked only once — the user's rule for repeated
 * matrices. FNV-1a is enough: this is a cache key, not a security boundary.
 */
export function unitSignature(annotations: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const annotation of annotations) {
    for (let i = 0; i < annotation.length; i += 1) {
      hash ^= annotation.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${annotations.length}:${hash.toString(16).padStart(8, '0')}`;
}

/**
 * Confirmation memory: column-unit signature → column index → confirmed unit (or `NO_UNIT`).
 *
 * Keyed by signature, not by matrix id, so the same headers in the same order — a re-opened
 * file, or a second card reading the same file — reuse the answer without asking again.
 */
export type UnitConfirmations = Readonly<Record<string, Readonly<Record<number, string>>>>;

interface MatrixUnitView {
  readonly signature: string;
  /** One resolution per column, in column order, with confirmations already applied. */
  readonly resolutions: readonly UnitResolution[];
}

/**
 * One manual unit constant of a WORKSPACE (units L1b §B2, decision §三).
 *
 * "g" is the textbook case: a gram or the standard gravity acceleration, and only the
 * project's author knows which one their instrument means. The entry is the same information
 * a registry entry carries (`dimension` + `factor` to that dimension's base unit), so a
 * column whose header resolves to the token behaves exactly like a registered unit after it.
 * A constant never converts anything by itself: it answers "what does this token MEAN".
 */
export interface UnitConstant {
  readonly dimension: string;
  readonly factor: number;
}

/** Manual constants keyed by the token a header carries (`g`, `Gs`, `N`…). */
export type UnitConstants = Readonly<Record<string, UnitConstant>>;

/**
 * The EXTRA context a caller can hand `columnUnitResolutions` (units L1b §B2, additive).
 *
 * Layer order per column — the resolution chain of the decision §三 (card > workspace >
 * global), expressed on the one function every consumer already calls:
 *
 *   1. a manual CONSTANT of this workspace whose token the header carries  → recognized with
 *      that dimension/factor (a workspace definition always wins: it is the user saying what
 *      the ambiguous spelling means in THIS project);
 *   2. the confirmation memory `[signature][index]` (the workspace's own answers, including
 *      the explicit output-unit assertions of L1a);
 *   3. `inherited[signature][index]` — the DERIVED unit of a unit-preserving formula output
 *      (units L2a). It sits below the user's own answers because it is a machine inference,
 *      and above the global pre-confirmation because it names THIS table's column;
 *   4. `preconfirm[token]` — the GLOBAL pre-confirmation, the application-wide default;
 *   5. the resolver's own parse.
 *
 * `undefined` context (the two-argument call) must keep the pre-L1b behaviour exactly, so
 * every step below is skipped when its input is absent.
 */
export interface UnitResolutionContext {
  /** Global pre-confirmation: header token → registered unit (decision §三, global layer). */
  readonly preconfirm?: Readonly<Record<string, string>>;
  /** Manual constants of the workspace that owns the table. Never global, never merged. */
  readonly constants?: UnitConstants;
  /**
   * Derived units of unit-preserving formula outputs (units L2a), keyed by result column-unit
   * signature then column index. Session state, never persisted, never merged with the
   * workspace's own answers — the store keeps it in `inheritedUnits`, apart from
   * `unitConfirmations`. A derived unit is only ever applied where nothing else answered:
   * a user confirmation (or `'none'`) on that column still wins.
   */
  readonly inherited?: Readonly<Record<string, Readonly<Record<number, string>>>>;
}

/** A constant the resolver could not use (unregistered/odd spelling) is skipped, not guessed. */
function usableConstant(constant: UnitConstant | undefined): UnitConstant | null {
  if (!constant) return null;
  const dimension = typeof constant.dimension === 'string' ? constant.dimension.trim() : '';
  const factor = constant.factor;
  if (dimension === '') return null;
  if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) return null;
  return { dimension, factor };
}

/**
 * A column whose header carries a manually defined constant.
 *
 * The token comes from the resolver's own parse (`base.token`), never from a second header
 * grammar: whatever spelling the resolver read is the spelling the definition is looked up
 * by, so `wind_g` and `weight_g` share one constant exactly like they share one token.
 */
function withConstant(
  base: UnitResolution,
  constant: UnitConstant | null,
): UnitResolution | null {
  if (!constant || base.token === '') return null;
  return {
    state: 'recognized',
    unit: base.token,
    token: base.token,
    span: base.span,
    candidates: [],
    // A manually defined constant is a quantity with a dimension, so it is convertible by
    // construction: that is the whole point of writing `g → acceleration 9.80665` down.
    scalar: true,
    dimension: constant.dimension,
    factor: constant.factor,
  };
}

/**
 * Derive every column's unit for one matrix. Pure: the matrix stores no unit, this is always
 * `annotation + confirmation memory` (plus, optionally, the global pre-confirmations and the
 * workspace's manual constants), recomputed at read time so a confirm never has to mutate
 * (or re-serialise) the data.
 *
 * The third argument is ADDITIVE: omitted (the pre-L1b two-argument call) it changes nothing
 * — the same resolution, column for column, as before the context existed.
 */
export function columnUnitResolutions(
  annotations: readonly string[],
  confirmations: UnitConfirmations,
  context?: UnitResolutionContext,
): MatrixUnitView {
  const signature = unitSignature(annotations);
  const perColumn = confirmations[signature];
  const constants = context?.constants;
  const preconfirm = context?.preconfirm;
  const inheritedColumn = context?.inherited?.[signature];
  const resolutions = annotations.map((annotation, index) => {
    const base = resolveUnit(annotation);
    const constant = constants ? usableConstant(constants[base.token]) : null;
    const manual = withConstant(base, constant);
    if (manual) return manual;
    // Workspace confirmation first (the L1a memory, incl. the `'none'` rejection), then the
    // DERIVED inheritance of this exact column (units L2a) — which only applies when the user
    // has said nothing here — then the global pre-confirmation the decision calls "the
    // application default".
    const confirmed =
      perColumn?.[index] ??
      inheritedColumn?.[index] ??
      (preconfirm ? preconfirm[base.token] : undefined);
    return resolveConfirmed(annotation, confirmed);
  });
  return { signature, resolutions };
}

/**
 * Every registered convertible (scalar) unit, in registry order.
 *
 * The convert card's target picker lists these filtered to the source column's dimension.
 * Pure enumeration — it adds no resolution behaviour, so the shared parse fixtures are
 * unaffected. Non-scalar units (°C/dB/HRC/AU) are excluded: they have no multiplicative
 * conversion and must never appear as a target.
 */
export function convertibleUnits(): UnitCandidate[] {
  return entries
    .filter((entry) => entry.scalar)
    .map((entry) => ({
      unit: entry.unit,
      dimension: entry.dimension,
      factor: entry.factor,
      scalar: entry.scalar,
    }));
}
