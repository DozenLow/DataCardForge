// Column units v1 — registry, suffix resolver and the `builtin:unit-convert` arithmetic.
//
// This is a semantic port of `web/src/core/units.ts`. The port is *literal* on purpose: the
// factor constants, the order of the lookup tables, the ambiguity overrides and the suffix
// grammar are transcribed one-for-one, because `web/tests/fixtures/units/parse.json` is judged
// by both resolvers and any "improvement" here becomes a silent TS/C++ divergence. Every
// non-obvious decision below carries the TS line it mirrors.
#include "units.h"

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <map>
#include <set>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace dc {

namespace {

// ── Registry ────────────────────────────────────────────────────────────────────────────
//
// An entry is spelled several ways (`u`+symbol and `µ`+symbol, `lpm` and `L_min`); exact
// spelling wins over case folding, so `Nm` (N·m) and `nm` (nanometre) are different entries.
struct Entry {
  std::string unit;
  std::string dimension;
  double factor = 0.0;
  bool scalar = false;
  std::vector<std::string> spellings;
};

struct PrefixFactor {
  const char* prefix;
  double factor;
};

// units.ts PREFIX_FACTOR. Order is irrelevant for exact lookup but kept as published.
const std::vector<PrefixFactor>& prefixFactors() {
  static const std::vector<PrefixFactor> kTable = {
      {"n", 1e-9}, {"\u00b5", 1e-6}, {"m", 1e-3}, {"c", 1e-2}, {"d", 1e-1},
      {"h", 1e2},  {"k", 1e3},       {"M", 1e6},  {"G", 1e9},
  };
  return kTable;
}

struct BaseDef {
  const char* symbol;
  const char* dimension;
  double factor;
  std::vector<const char*> prefixes;  // curated: `mV` exists, `MV` does not
};

// units.ts BASES — same order (it decides the order of `candidates` for a folded collision).
const std::vector<BaseDef>& bases() {
  static const std::vector<BaseDef> kTable = {
      {"m", "length", 1.0, {"n", "\u00b5", "m", "c", "k", "M"}},
      {"g", "mass", 1e-3, {"\u00b5", "m", "k", "n"}},
      {"s", "time", 1.0, {"n", "\u00b5", "m", "k", "M"}},
      {"A", "current", 1.0, {"\u00b5", "m", "k"}},
      {"V", "voltage", 1.0, {"\u00b5", "m", "k"}},
      {"W", "power", 1.0, {"\u00b5", "m", "k", "M", "G"}},
      {"J", "energy", 1.0, {"m", "k", "M", "G"}},
      {"N", "force", 1.0, {"\u00b5", "m", "k", "M"}},
      {"Pa", "pressure", 1.0, {"m", "h", "k", "M", "G"}},
      {"Hz", "frequency", 1.0, {"m", "k", "M", "G"}},
      {"L", "volume", 1e-3, {"\u00b5", "m", "d"}},
      {"mol", "amount", 1.0, {"n", "\u00b5", "m"}},
      {"K", "temperature_absolute", 1.0, {"m"}},
      {"bar", "pressure", 1e5, {"m"}},
  };
  return kTable;
}

double prefixFactorFor(const std::string& prefix) {
  for (const PrefixFactor& p : prefixFactors()) {
    if (prefix == p.prefix) return p.factor;
  }
  return 0.0;
}

// units.ts EXTRAS — composite / non-prefix units, table entries with no grammar behind them.
std::vector<Entry> extras() {
  const std::string micro = "\u00b5";
  return {
      {"min", "time", 60.0, true, {"min"}},
      {"h", "time", 3600.0, true, {"h"}},
      {"d", "time", 86400.0, true, {"d"}},
      // 1.0/60.0, written as the same expression as TS so the compile-time constant is the
      // same double (a literal 0.016666666666666666 would also be, but this cannot drift).
      {"rpm", "frequency", 1.0 / 60.0, true, {"rpm", "r/min"}},
      {"L/min", "flow", 1e-3 / 60.0, true, {"L/min", "L_min", "lpm"}},
      {"m/s", "velocity", 1.0, true, {"m/s", "m_s", "ms"}},
      {"mm/s", "velocity", 1e-3, true, {"mm/s", "mm_s"}},
      {"km/h", "velocity", 1.0 / 3.6, true, {"km/h", "km_h", "kmh"}},
      {"N\u00b7m", "torque", 1.0, true, {"N\u00b7m", "N_m", "Nm"}},
      {"A\u00b7h", "charge", 3600.0, true, {"A\u00b7h", "Ah", "AH"}},
      {"mAh", "charge", 3.6, true, {"mAh", "mah"}},
      {"kWh", "energy", 3.6e6, true, {"kWh"}},
      {"kWh/m\u00b2", "energy_per_area", 3.6e6, true,
       {"kWh/m\u00b2", "kWh_m2", "kwh_m2"}},
      {"W/m\u00b2", "power_per_area", 1.0, true, {"W/m\u00b2", "W_m2", "wm2"}},
      {"mg/L", "mass_concentration", 1e-3, true, {"mg/L", "mg_l"}},
      {micro + "g/mL", "mass_concentration", 1e-3, true,
       {micro + "g/mL", "ug/mL", "ug_ml"}},
      {micro + "g/m\u00b3", "mass_concentration", 1e-9, true,
       {micro + "g/m\u00b3", "ug/m3", "ugm3"}},
      {micro + "mol/min", "molar_flow", 1e-6 / 60.0, true, {micro + "mol/min", "umol_min"}},
      {"mM", "molar_concentration", 1.0, true, {"mM"}},
      {"pct", "ratio", 1e-2, true, {"pct", "%"}},
      {"ppm", "ratio", 1e-6, true, {"ppm"}},
      {"ppb", "ratio", 1e-9, true, {"ppb"}},
      {micro + "\u03b5", "strain", 1e-6, true, {micro + "\u03b5", "ue"}},
      {"kUSD", "currency_usd", 1e3, true, {"kUSD", "kusd"}},
      // Opaque: readable label, no conversion, no algebra.
      {"AU", "", 0.0, false, {"AU", "au"}},
      {"mAU", "", 0.0, false, {"mAU", "mau"}},
      {"mAU\u00b7s", "", 0.0, false, {"mAU\u00b7s", "mAU_s", "mau\u00b7s", "mau_s"}},
      {"\u03a9", "resistance", 1.0, true, {"\u03a9", "ohm"}},
      {"k\u03a9", "resistance", 1e3, true, {"k\u03a9", "kohm"}},
      // Non-scalar: affine / logarithmic / empirical scales — the v1 decision keeps them labels.
      {"\u00b0C", "", 0.0, false,
       {"\u2103", "\u00b0C", "\u00b0c", "c", "C", "degC", "degc"}},
      {"\u00b0F", "", 0.0, false, {"\u2109", "\u00b0F", "\u00b0f", "degF", "degf"}},
      {"pH", "", 0.0, false, {"pH", "ph"}},
      {"dB", "", 0.0, false, {"dB", "db"}},
      {"dBm", "", 0.0, false, {"dBm", "dbm"}},
      {"HRC", "", 0.0, false, {"HRC", "hrc"}},
      {"HV", "", 0.0, false, {"HV", "hv"}},
      {"HB", "", 0.0, false, {"HB", "hb"}},
  };
}

// Generated once from BASES × prefixes, then the extras — exactly the order units.ts
// registers in, because `BY_UNIT` and the folded bucket list depend on it.
const std::vector<Entry>& registry() {
  static const std::vector<Entry> kEntries = [] {
    std::vector<Entry> out;
    for (const BaseDef& base : bases()) {
      Entry plain;
      plain.unit = base.symbol;
      plain.dimension = base.dimension;
      plain.factor = base.factor;
      plain.scalar = true;
      plain.spellings = {base.symbol};
      out.push_back(std::move(plain));
      for (const char* prefix : base.prefixes) {
        const double multiplier = prefixFactorFor(prefix);
        if (multiplier == 0.0) continue;
        Entry pre;
        pre.unit = std::string(prefix) + base.symbol;
        pre.dimension = base.dimension;
        pre.factor = base.factor * multiplier;
        pre.scalar = true;
        pre.spellings = {pre.unit};
        // `um` is how half the world types `µm`; both must resolve to the same entry.
        if (std::string(prefix) == "\u00b5") pre.spellings.push_back(std::string("u") + base.symbol);
        out.push_back(std::move(pre));
      }
    }
    for (Entry extra : extras()) out.push_back(std::move(extra));
    // units.ts DIMENSIONLESS — dimensionless unity (`[1]`, `[-]`). It has no suffix
    // spelling on purpose: a trailing `_1` is a column counter, never a unit.
    Entry dimensionless;
    dimensionless.unit = "1";
    dimensionless.dimension = "dimensionless";
    dimensionless.factor = 1.0;
    dimensionless.scalar = true;
    out.push_back(std::move(dimensionless));
    return out;
  }();
  return kEntries;
}

// ASCII-only lower-casing, matching the TS resolver's `foldCase`. Non-ASCII unit symbols
// (Ω, µ, µε, ℃) must match exactly: JS `toLowerCase` also folds Greek capitals (Ω → ω,
// Ε → ε), which this byte-level resolver must not do, or TS and C++ would disagree on
// headers such as `Impedance_kω` / `x_µΕ`. std::tolower is deliberately not used: it is
// locale-sensitive and would fold `I` to a dotless `ı` under tr_TR.
std::string foldAscii(const std::string& s) {
  std::string out = s;
  for (char& ch : out) {
    const unsigned char uc = static_cast<unsigned char>(ch);
    if (uc < 0x80) ch = static_cast<char>(std::tolower(uc));
  }
  return out;
}

const std::unordered_map<std::string, const Entry*>& exactIndex() {
  static const std::unordered_map<std::string, const Entry*> kIndex = [] {
    std::unordered_map<std::string, const Entry*> map;
    for (const Entry& entry : registry()) {
      for (const std::string& spelling : entry.spellings) {
        // First registration wins (map.has check in TS).
        map.emplace(spelling, &entry);
      }
    }
    return map;
  }();
  return kIndex;
}

const std::unordered_map<std::string, std::vector<const Entry*>>& foldedIndex() {
  static const std::unordered_map<std::string, std::vector<const Entry*>> kIndex = [] {
    std::unordered_map<std::string, std::vector<const Entry*>> map;
    for (const Entry& entry : registry()) {
      for (const std::string& spelling : entry.spellings) {
        std::vector<const Entry*>& bucket = map[foldAscii(spelling)];
        // `bucket.includes(entry)` in TS compares entry identity; here every entry has a
        // distinct canonical unit, so identity is the pointer.
        if (std::find(bucket.begin(), bucket.end(), &entry) == bucket.end()) {
          bucket.push_back(&entry);
        }
      }
    }
    return map;
  }();
  return kIndex;
}

const std::unordered_map<std::string, const Entry*>& byUnitIndex() {
  static const std::unordered_map<std::string, const Entry*> kIndex = [] {
    std::unordered_map<std::string, const Entry*> map;
    for (const Entry& entry : registry()) map.emplace(entry.unit, &entry);
    return map;
  }();
  return kIndex;
}

// Tokens whose one spelling has two readings. They stay ambiguous even when the exact spelling
// would resolve, because the collision is semantic (`time_ms` vs `wind_ms`).
const std::map<std::string, std::vector<std::string>>& ambiguousTokens() {
  static const std::map<std::string, std::vector<std::string>> kTable = {
      {"ms", {"ms", "m/s"}},
      {"mm", {"mm", "mM"}},
      {"mw", {"mW", "MW"}},
      {"ph", {"pH"}},
  };
  return kTable;
}

// Header suffixes that are never units (`batch_no`, `sample_id`, `line_a_units`).
const std::set<std::string>& stopTokens() {
  static const std::set<std::string> kSet = {"id",   "no",    "num", "nr",   "index",
                                             "idx",  "unit",  "units", "qty", "count"};
  return kSet;
}

// ── Small predicates used by the grammar ──────────────────────────────────────────────

bool isAsciiAlpha(char ch) {
  const unsigned char c = static_cast<unsigned char>(ch);
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
}

bool isAsciiDigit(char ch) {
  const unsigned char c = static_cast<unsigned char>(ch);
  return c >= '0' && c <= '9';
}

bool isSpaceChar(char ch) {
  // The single-byte members of JS `\s` plus trim(): space, tab, LF, CR, VT, FF. NBSP is
  // multi-byte in UTF-8 and is handled code-point-aware at the trim boundaries below.
  // Enough for header text; the resolver never trims anything else.
  return ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '\v' || ch == '\f';
}

// U+00A0 (UTF-8 0xC2 0xA0). JS String.trim() removes it, so a boundary NBSP must not keep
// the C++ resolver from seeing the same suffix the TS side sees.
bool isNbspAt(const std::string& s, size_t i) {
  return i + 1 < s.size() && static_cast<unsigned char>(s[i]) == 0xC2 &&
         static_cast<unsigned char>(s[i + 1]) == 0xA0;
}

// Byte length of the leading whitespace run — the same boundary rule trimAscii applies,
// exposed so resolveUnit can shift its spans back into the original annotation's offsets.
size_t leadingTrimBytes(const std::string& s) {
  size_t begin = 0;
  while (begin < s.size()) {
    if (isSpaceChar(s[begin])) {
      ++begin;
      continue;
    }
    if (isNbspAt(s, begin)) {
      begin += 2;
      continue;
    }
    break;
  }
  return begin;
}

std::string trimAscii(const std::string& s) {
  const size_t begin = leadingTrimBytes(s);
  size_t end = s.size();
  while (end > begin) {
    if (isSpaceChar(s[end - 1])) {
      --end;
      continue;
    }
    if (end - begin >= 2 && isNbspAt(s, end - 2)) {
      end -= 2;
      continue;
    }
    break;
  }
  return s.substr(begin, end - begin);
}

// units.ts SINGLE_LETTER = /^[A-Za-z]$/ — one ASCII letter, nothing more.
bool isSingleLetter(const std::string& s) { return s.size() == 1 && isAsciiAlpha(s[0]); }

// units.ts NUMERIC = /^\d+(?:[.,]\d+)?$/ — `001`, `1.5`: a column counter, not a unit.
bool isNumericToken(const std::string& s) {
  if (s.empty()) return false;
  size_t i = 0;
  while (i < s.size() && isAsciiDigit(s[i])) ++i;
  if (i == 0) return false;
  if (i == s.size()) return true;
  if (s[i] != '.' && s[i] != ',') return false;
  ++i;
  if (i == s.size()) return false;
  while (i < s.size() && isAsciiDigit(s[i])) ++i;
  return i == s.size();
}

// ── Byte helpers for the UTF-8 aware suffix scan ──────────────────────────────────────

// Length of the UTF-8 sequence starting at `i` (1 for a malformed lead byte, so the scan
// always advances).
size_t utf8Length(const std::string& s, size_t i) {
  const unsigned char c = static_cast<unsigned char>(s[i]);
  size_t len = 1;
  if (c >= 0xF0) len = 4;
  else if (c >= 0xE0) len = 3;
  else if (c >= 0xC0) len = 2;
  if (i + len > s.size()) return 1;
  // Well-formed sequences only; a truncated tail is treated as one byte.
  for (size_t k = 1; k < len; ++k) {
    if ((static_cast<unsigned char>(s[i + k]) & 0xC0) != 0x80) return 1;
  }
  return len;
}

// The one member of `cps` (an opening or closing bracket glyph) starting at `i`, or "".
std::string matchCodePoint(const std::string& s, size_t i, const std::vector<std::string>& cps) {
  for (const std::string& cp : cps) {
    if (s.compare(i, cp.size(), cp) == 0) return cp;
  }
  return std::string();
}

const std::vector<std::string>& openBrackets() {
  static const std::vector<std::string> kSet = {
      "(", "\uff08", "[", "\uff3b", "\u3010"};  // ( （ [ ［ 【
  return kSet;
}

const std::vector<std::string>& closeBrackets() {
  static const std::vector<std::string> kSet = {
      ")", "\uff09", "]", "\uff3d", "\u3011"};  // ) ） ] ］ 】
  return kSet;
}

// units.ts BRACKET_SUFFIX = /[(（[［【]\s*([^()（）[\]［］【】]+?)\s*[)）\]］】]\s*$/ with the JS
// semantics that make it work: `.` does not cross a newline, `\s*` is greedy but backtracks,
// and `[...]+?` (lazy) is anchored by `$`, so for a given closing bracket the LAST opening
// bracket before it wins. That is why this is not a left-to-right regex scan.
struct BracketSuffix {
  size_t matchStart = 0;  // byte offset of the opening bracket
  size_t innerStart = 0;
  size_t innerLength = 0;
};

bool bracketSuffix(const std::string& s, BracketSuffix* out) {
  // Tokenise once into code points, then reason in index space — measuring lengths backwards
  // through a UTF-8 byte string is exactly the kind of arithmetic that silently lands mid-glyph.
  std::vector<std::pair<size_t, size_t>> cps;  // (byte offset, byte length) per code point
  for (size_t i = 0; i < s.size();) {
    const size_t len = utf8Length(s, i);
    cps.emplace_back(i, len);
    i += len;
  }
  size_t n = cps.size();

  // `\s*$` after the closing bracket.
  while (n > 0 && cps[n - 1].second == 1 && isSpaceChar(s[cps[n - 1].first])) --n;
  if (n == 0) return false;

  // The closing bracket must END the trimmed string.
  const std::string closeGlyph = matchCodePoint(s, cps[n - 1].first, closeBrackets());
  if (closeGlyph.empty() || cps[n - 1].second != closeGlyph.size()) return false;
  const size_t contentEndCp = n - 1;  // exclusive upper bound of the inner text (code points)

  // The LAST opening bracket before it wins (the lazy `[^…]+?` is anchored by `$`). Whatever
  // sits between the two must be free of bracket glyphs; an empty body is not a match, but an
  // earlier opening bracket may still be.
  for (size_t openCp = contentEndCp; openCp-- > 0;) {
    const std::string openGlyph = matchCodePoint(s, cps[openCp].first, openBrackets());
    if (openGlyph.empty()) continue;
    size_t innerFirst = openCp + 1;
    while (innerFirst < contentEndCp && cps[innerFirst].second == 1 &&
           isSpaceChar(s[cps[innerFirst].first])) {
      ++innerFirst;
    }
    if (innerFirst >= contentEndCp) continue;  // `+?` needs at least one character
    const size_t innerStart = cps[innerFirst].first;
    const size_t innerEnd = cps[contentEndCp].first;
    out->matchStart = cps[openCp].first;
    out->innerStart = innerStart;
    out->innerLength = innerEnd - innerStart;
    return true;
  }
  return false;
}

// ── Suffix enumeration ────────────────────────────────────────────────────────────────

struct Suffix {
  std::string token;
  size_t start = 0;
  size_t end = 0;
};

UnitCandidate toCandidate(const Entry& entry) {
  UnitCandidate c;
  c.unit = entry.unit;
  c.dimension = entry.dimension;
  c.factor = entry.factor;
  c.scalar = entry.scalar;
  return c;
}

UnitResolution makeUnknown(const std::string& token, const Suffix* span) {
  UnitResolution r;
  r.state = UnitState::Unknown;
  r.unit.clear();
  r.token = token;
  if (span != nullptr) {
    r.hasSpan = true;
    r.span = {span->start, span->end};
  }
  return r;
}

UnitResolution makeAmbiguous(const std::string& token, const Suffix& span,
                             const std::vector<const Entry*>& candidates) {
  std::vector<UnitCandidate> reported;
  reported.reserve(candidates.size());
  for (const Entry* entry : candidates) reported.push_back(toCandidate(*entry));
  UnitResolution r;
  r.state = UnitState::Ambiguous;
  r.unit.clear();
  r.token = token;
  r.hasSpan = true;
  r.span = {span.start, span.end};
  r.candidates = std::move(reported);
  return r;
}

UnitResolution makeAmbiguousCandidates(const std::string& token, const Suffix& span,
                                       const std::vector<UnitCandidate>& candidates) {
  UnitResolution r;
  r.state = UnitState::Ambiguous;
  r.unit.clear();
  r.token = token;
  r.hasSpan = true;
  r.span = {span.start, span.end};
  r.candidates = candidates;
  return r;
}

UnitResolution makeRecognized(const Entry& entry, const std::string& token, const Suffix& span) {
  UnitResolution r;
  r.state = UnitState::Recognized;
  r.unit = entry.unit;
  r.token = token;
  r.hasSpan = true;
  r.span = {span.start, span.end};
  r.scalar = entry.scalar;
  r.dimension = entry.dimension;
  r.factor = entry.factor;
  return r;
}

UnitResolution makeRecognizedCustom(const std::string& unit, bool scalar,
                                    const std::string& dimension, double factor,
                                    const std::string& token, const Suffix& span) {
  UnitResolution r;
  r.state = UnitState::Recognized;
  r.unit = unit;
  r.token = token;
  r.hasSpan = true;
  r.span = {span.start, span.end};
  r.scalar = scalar;
  r.dimension = dimension;
  r.factor = factor;
  return r;
}

// ── Composite unit expressions (mirror web/src/core/units.ts, decision 2026-12-17) ────
//
// The grammar and the two traps (legacy fold vs. expression operators; folded collisions
// stay ambiguous, single letters do not) are described in the TS module. Keep the two
// files in lockstep: the shared parse fixture is judged by both resolvers.

uint32_t decodeCodePointAt(const std::string& s, size_t i, size_t* length) {
  const unsigned char c = static_cast<unsigned char>(s[i]);
  uint32_t value = 0;
  if (c < 0x80) {
    *length = 1;
    return c;
  }
  if ((c & 0xE0) == 0xC0) {
    *length = 2;
    value = c & 0x1F;
  } else if ((c & 0xF0) == 0xE0) {
    *length = 3;
    value = c & 0x0F;
  } else if ((c & 0xF8) == 0xF0) {
    *length = 4;
    value = c & 0x07;
  } else {
    *length = 1;
    return c;
  }
  if (i + *length > s.size()) {
    *length = 1;
    return c;
  }
  for (size_t k = 1; k < *length; ++k) {
    value = (value << 6) | (static_cast<unsigned char>(s[i + k]) & 0x3F);
  }
  return value;
}

// Superscript digit/sign code points → the ASCII they stand for, else '\0'.
char superscriptAscii(uint32_t code) {
  switch (code) {
    case 0x2070: return '0';  // ⁰
    case 0x00B9: return '1';  // ¹
    case 0x00B2: return '2';  // ²
    case 0x00B3: return '3';  // ³
    case 0x2074: return '4';  // ⁴
    case 0x2075: return '5';  // ⁵
    case 0x2076: return '6';  // ⁶
    case 0x2077: return '7';  // ⁷
    case 0x2078: return '8';  // ⁸
    case 0x2079: return '9';  // ⁹
    case 0x207A: return '+';  // ⁺
    case 0x207B: return '-';  // ⁻
    default: return '\0';
  }
}

bool hasExpressionMarkers(const std::string& s) {
  for (size_t i = 0; i < s.size();) {
    size_t len = 0;
    const uint32_t code = decodeCodePointAt(s, i, &len);
    if (s[i] == '/' || s[i] == '*' || s[i] == '^' || code == 0x00B7 || code == 0x00D7 ||
        superscriptAscii(code) != '\0') {
      return true;
    }
    i += len;
  }
  return false;
}

bool parseInteger(const std::string& digits, int* out) {
  if (digits.empty() || digits.size() > 8) return false;
  size_t i = 0;
  bool negative = false;
  if (digits[0] == '+' || digits[0] == '-') {
    negative = digits[0] == '-';
    i = 1;
  }
  if (i >= digits.size()) return false;
  int value = 0;
  for (; i < digits.size(); ++i) {
    if (digits[i] < '0' || digits[i] > '9') return false;
    value = value * 10 + (digits[i] - '0');
  }
  *out = negative ? -value : value;
  return true;
}

// Trailing superscript run (`m⁻¹`, `s²`) → base + exponent.
bool splitSuperscriptExponent(const std::string& token, std::string* base, int* exponent) {
  // Walk code points once; remember the first code point of the trailing superscript run.
  std::vector<std::pair<size_t, char>> cps;  // (byte offset, ascii) per code point
  for (size_t i = 0; i < token.size();) {
    size_t len = 0;
    const uint32_t code = decodeCodePointAt(token, i, &len);
    const char ascii = superscriptAscii(code);
    cps.emplace_back(i, ascii);
    i += len;
  }
  if (cps.empty() || cps.back().second == '\0') return false;
  size_t first = cps.size();
  while (first > 0 && cps[first - 1].second != '\0') --first;
  std::string digits;
  for (size_t k = first; k < cps.size(); ++k) digits += cps[k].second;
  int value = 0;
  if (!parseInteger(digits, &value)) return false;
  *base = token.substr(0, cps[first].first);
  *exponent = value;
  return true;
}

// `m^2`, `s^-1`, `m^+2` at the end of a token.
bool splitCaretExponent(const std::string& token, std::string* base, int* exponent) {
  const size_t caret = token.rfind('^');
  if (caret == std::string::npos || caret == 0) return false;
  int value = 0;
  if (!parseInteger(token.substr(caret + 1), &value)) return false;
  *base = token.substr(0, caret);
  *exponent = value;
  return true;
}

// A bare trailing integer (`m2`) — only legal inside an expression.
bool splitBareExponent(const std::string& token, std::string* base, int* exponent) {
  size_t digits = 0;
  size_t i = token.size();
  while (i > 0 && isAsciiDigit(token[i - 1])) {
    --i;
    ++digits;
  }
  if (digits == 0 || i == 0) return false;
  int value = 0;
  if (!parseInteger(token.substr(i), &value)) return false;
  *base = token.substr(0, i);
  *exponent = value;
  return true;
}

std::string exponentSuffix(int exponent) {
  if (exponent == 1) return "";
  if (exponent == 2) return "\u00b2";
  if (exponent == 3) return "\u00b3";
  if (exponent == -1) return "\u207b\u00b9";
  if (exponent == -2) return "\u207b\u00b2";
  if (exponent == -3) return "\u207b\u00b3";
  return "^" + std::to_string(exponent);
}

struct ParsedFactor {
  const Entry* entry = nullptr;
  int exponent = 1;
};

struct ParsedExpression {
  // Written order; denominator factors already carry negative exponents.
  std::vector<ParsedFactor> factors;
  size_t denominatorCount = 0;
  bool usedDivision = false;
};

enum class ExpressionParseKind { Ok, Ambiguous, Invalid };

struct ExpressionParse {
  ExpressionParseKind kind = ExpressionParseKind::Invalid;
  ParsedExpression expression;
  std::vector<const Entry*> ambiguous;
};

struct AtomOutcome {
  enum class Kind { Entry, Ambiguous, None };
  Kind kind = Kind::None;
  const Entry* entry = nullptr;
  std::vector<const Entry*> entries;
};

AtomOutcome resolveExpressionAtom(const std::string& token) {
  AtomOutcome out;
  if (token == "1" || token == "-" || token == "\u2013" || token == "\u2014") {
    const auto& byUnit = byUnitIndex();
    const auto it = byUnit.find("1");
    if (it != byUnit.end()) {
      out.kind = AtomOutcome::Kind::Entry;
      out.entry = it->second;
    }
    return out;
  }
  const std::string normalized = normalizeUnitToken(token);
  const auto& overrides = ambiguousTokens();
  const auto overrideIt = overrides.find(foldAscii(normalized));
  if (overrideIt != overrides.end()) {
    out.kind = AtomOutcome::Kind::Ambiguous;
    for (const std::string& unit : overrideIt->second) {
      const auto& byUnit = byUnitIndex();
      const auto entryIt = byUnit.find(unit);
      if (entryIt != byUnit.end()) out.entries.push_back(entryIt->second);
    }
    return out;
  }
  const auto& exact = exactIndex();
  const auto exactIt = exact.find(normalized);
  if (exactIt != exact.end()) {
    out.kind = AtomOutcome::Kind::Entry;
    out.entry = exactIt->second;
    return out;
  }
  const auto& folded = foldedIndex();
  const auto foldedIt = folded.find(foldAscii(normalized));
  if (foldedIt != folded.end() && !foldedIt->second.empty()) {
    if (foldedIt->second.size() == 1) {
      out.kind = AtomOutcome::Kind::Entry;
      out.entry = foldedIt->second[0];
    } else {
      out.kind = AtomOutcome::Kind::Ambiguous;
      out.entries = foldedIt->second;
    }
  }
  return out;
}

struct FactorOutcome {
  bool ok = false;
  const Entry* entry = nullptr;
  int exponent = 1;
  bool ambiguous = false;
  std::vector<const Entry*> entries;
};

FactorOutcome parseExpressionFactor(const std::string& token) {
  FactorOutcome out;
  if (token.empty()) return out;
  std::string base = token;
  int exponent = 1;
  const bool dimensionless =
      token == "1" || token == "-" || token == "\u2013" || token == "\u2014";
  if (!dimensionless) {
    std::string trial;
    int value = 0;
    if (splitSuperscriptExponent(token, &trial, &value)) {
      base = trial;
      exponent = value;
    } else if (splitCaretExponent(token, &trial, &value)) {
      base = trial;
      exponent = value;
    } else if (splitBareExponent(token, &trial, &value)) {
      base = trial;
      exponent = value;
    }
  }
  if (exponent == 0) return out;
  const AtomOutcome atom = resolveExpressionAtom(base);
  if (atom.kind == AtomOutcome::Kind::None) return out;
  if (atom.kind == AtomOutcome::Kind::Ambiguous) {
    out.ambiguous = true;
    out.entries = atom.entries;
    return out;
  }
  out.ok = true;
  out.entry = atom.entry;
  out.exponent = exponent;
  return out;
}

std::vector<std::string> splitProductSide(const std::string& side) {
  std::vector<std::string> tokens;
  size_t start = 0;
  for (size_t i = 0; i < side.size();) {
    size_t len = 0;
    const uint32_t code = decodeCodePointAt(side, i, &len);
    if (side[i] == '*' || code == 0x00B7 || code == 0x00D7) {
      tokens.push_back(side.substr(start, i - start));
      start = i + len;
    }
    i += len;
  }
  tokens.push_back(side.substr(start));
  return tokens;
}

struct SideOutcome {
  bool ok = false;
  bool ambiguous = false;
  std::vector<const Entry*> entries;
  std::vector<ParsedFactor> factors;
};

SideOutcome parseExpressionSide(const std::string& side) {
  SideOutcome out;
  if (side.empty()) return out;
  const std::vector<std::string> tokens = splitProductSide(side);
  for (const std::string& token : tokens) {
    if (token.empty()) return SideOutcome();
    const FactorOutcome factor = parseExpressionFactor(token);
    if (!factor.ok) {
      if (factor.ambiguous) {
        out.ambiguous = true;
        out.entries = factor.entries;
      }
      return out;
    }
    out.factors.push_back({factor.entry, factor.exponent});
  }
  out.ok = true;
  return out;
}

ExpressionParse parseUnitExpression(const std::string& input) {
  ExpressionParse result;
  std::string text;
  for (size_t i = 0; i < input.size();) {
    if (isNbspAt(input, i)) {
      i += 2;
      continue;
    }
    if (isSpaceChar(input[i])) {
      ++i;
      continue;
    }
    const size_t len = utf8Length(input, i);
    text.append(input, i, len);
    i += len;
  }
  if (text.empty()) return result;

  std::vector<std::string> sides;
  size_t start = 0;
  for (size_t i = 0; i < text.size(); ++i) {
    if (text[i] == '/') {
      sides.push_back(text.substr(start, i - start));
      start = i + 1;
    }
  }
  sides.push_back(text.substr(start));
  if (sides.size() > 2) return result;

  const SideOutcome numerator = parseExpressionSide(sides[0]);
  if (!numerator.ok) {
    if (numerator.ambiguous) {
      result.kind = ExpressionParseKind::Ambiguous;
      result.ambiguous = numerator.entries;
    }
    return result;
  }
  result.expression.factors = numerator.factors;
  if (sides.size() == 2) {
    const SideOutcome denominator = parseExpressionSide(sides[1]);
    if (!denominator.ok) {
      if (denominator.ambiguous) {
        result.kind = ExpressionParseKind::Ambiguous;
        result.ambiguous = denominator.entries;
      }
      return result;
    }
    result.expression.denominatorCount = denominator.factors.size();
    result.expression.usedDivision = true;
    for (const ParsedFactor& factor : denominator.factors) {
      result.expression.factors.push_back({factor.entry, -factor.exponent});
    }
  }
  result.kind = ExpressionParseKind::Ok;
  return result;
}

std::string printExpression(const ParsedExpression& expression) {
  if (expression.usedDivision && expression.denominatorCount == 1 &&
      !expression.factors.empty()) {
    const ParsedFactor& denominator = expression.factors.back();
    if (denominator.exponent < 0) {
      std::string top;
      for (size_t i = 0; i + 1 < expression.factors.size(); ++i) {
        if (!top.empty()) top += "\u00b7";
        top += expression.factors[i].entry->unit;
        top += exponentSuffix(expression.factors[i].exponent);
      }
      if (top.empty()) top = "1";
      return top + "/" + denominator.entry->unit + exponentSuffix(-denominator.exponent);
    }
  }
  std::string out;
  for (const ParsedFactor& factor : expression.factors) {
    if (!out.empty()) out += "\u00b7";
    out += factor.entry->unit;
    out += exponentSuffix(factor.exponent);
  }
  return out.empty() ? "1" : out;
}

std::string expressionKey(const std::vector<ParsedFactor>& factors) {
  std::map<std::string, int> combined;
  for (const ParsedFactor& factor : factors) combined[factor.entry->unit] += factor.exponent;
  std::string out;
  for (const auto& pair : combined) {
    if (pair.second == 0) continue;
    if (!out.empty()) out += "\u00b7";
    out += pair.first;
    out += ":";
    out += std::to_string(pair.second);
  }
  return out;
}

const std::unordered_map<std::string, const Entry*>& expressionIndex() {
  static const std::unordered_map<std::string, const Entry*> kIndex = [] {
    std::unordered_map<std::string, const Entry*> map;
    for (const Entry& entry : registry()) {
      const ExpressionParse parsed = parseUnitExpression(entry.unit);
      if (parsed.kind != ExpressionParseKind::Ok) continue;
      const std::string key = expressionKey(parsed.expression.factors);
      if (!key.empty() && map.find(key) == map.end()) map.emplace(key, &entry);
    }
    return map;
  }();
  return kIndex;
}

// units.ts lookupSpelling(): exact spelling then case-folded spelling, NO operator fold.
std::vector<const Entry*> lookupSpelling(const std::string& token) {
  const auto& exact = exactIndex();
  const auto exactIt = exact.find(token);
  if (exactIt != exact.end()) return {exactIt->second};
  const auto& folded = foldedIndex();
  const auto foldedIt = folded.find(foldAscii(token));
  if (foldedIt == folded.end()) return {};
  return foldedIt->second;
}

std::string foldKey(const std::string& raw) {
  std::string out;
  for (size_t i = 0; i < raw.size();) {
    if (isSpaceChar(raw[i])) {
      ++i;
      continue;
    }
    if (isNbspAt(raw, i)) {
      i += 2;
      continue;
    }
    size_t len = 0;
    const uint32_t code = decodeCodePointAt(raw, i, &len);
    const std::string cp = raw.substr(i, len);
    if (code == 0x03BC) {
      out += "\u00b5";
    } else if (code == '^') {
      // dropped: `m^2` and `m²` are the same spelling
    } else if (code == '/' || code == '*' || code == 0x00B7 || code == 0x00D7) {
      out += '_';
    } else {
      const char sup = superscriptAscii(code);
      if (sup != '\0') out += sup;
      else out += cp;
    }
    i += len;
  }
  return foldAscii(out);
}

const std::unordered_map<std::string, std::vector<const Entry*>>& keyedIndex() {
  static const std::unordered_map<std::string, std::vector<const Entry*>> kIndex = [] {
    std::unordered_map<std::string, std::vector<const Entry*>> map;
    for (const Entry& entry : registry()) {
      for (const std::string& spelling : entry.spellings) {
        const std::string key = foldKey(spelling);
        if (key.empty()) continue;
        std::vector<const Entry*>& bucket = map[key];
        if (std::find(bucket.begin(), bucket.end(), &entry) == bucket.end()) {
          bucket.push_back(&entry);
        }
      }
    }
    return map;
  }();
  return kIndex;
}

// Legacy lookup: exact, case-folded, then the folded-key index (slashes/dots/underscores).
std::vector<const Entry*> lookup(const std::string& token) {
  const std::string normalized = normalizeUnitToken(token);
  const auto& exact = exactIndex();
  const auto exactIt = exact.find(normalized);
  if (exactIt != exact.end()) return {exactIt->second};
  const auto& folded = foldedIndex();
  const auto foldedIt = folded.find(foldAscii(normalized));
  if (foldedIt != folded.end() && !foldedIt->second.empty()) return foldedIt->second;
  const auto& keyed = keyedIndex();
  const auto keyedIt = keyed.find(foldKey(normalized));
  if (keyedIt == keyed.end()) return {};
  return keyedIt->second;
}

UnitResolution resolveParsedExpression(const ParsedExpression& expression,
                                       const std::string& token, const Suffix& span) {
  const std::string key = expressionKey(expression.factors);
  if (key.empty()) {
    const auto& byUnit = byUnitIndex();
    const auto it = byUnit.find("1");
    if (it != byUnit.end()) return makeRecognized(*it->second, token, span);
  } else {
    const auto& index = expressionIndex();
    const auto row = index.find(key);
    if (row != index.end()) return makeRecognized(*row->second, token, span);
  }
  return makeRecognizedCustom(printExpression(expression), false, "", 0.0, token, span);
}

struct TokenResolution {
  bool matched = false;
  UnitResolution resolution;
};

TokenResolution resolveLegacyToken(const std::string& token, const Suffix& span) {
  TokenResolution out;
  const std::string normalized = normalizeUnitToken(token);
  if (normalized.empty() || isNumericToken(normalized) ||
      stopTokens().count(foldAscii(normalized)) != 0) {
    return out;
  }
  const auto& overrides = ambiguousTokens();
  const auto overrideIt = overrides.find(foldAscii(normalized));
  if (overrideIt != overrides.end()) {
    std::vector<const Entry*> candidates;
    for (const std::string& unit : overrideIt->second) {
      const auto& byUnit = byUnitIndex();
      const auto entryIt = byUnit.find(unit);
      if (entryIt != byUnit.end()) candidates.push_back(entryIt->second);
    }
    out.matched = true;
    out.resolution = makeAmbiguous(normalized, span, candidates);
    return out;
  }
  const std::vector<const Entry*> hits = lookup(normalized);
  if (hits.empty()) return out;
  out.matched = true;
  if (hits.size() > 1) {
    out.resolution = makeAmbiguous(normalized, span, hits);
    return out;
  }
  if (isSingleLetter(normalized)) {
    out.resolution = makeAmbiguous(normalized, span, {hits[0]});
    return out;
  }
  out.resolution = makeRecognized(*hits[0], normalized, span);
  return out;
}

TokenResolution resolveRunToken(const std::string& run, const Suffix& span) {
  TokenResolution out;
  if (run.empty()) return out;
  if (hasExpressionMarkers(run)) {
    const std::vector<const Entry*> direct = lookupSpelling(normalizeUnitToken(run));
    if (direct.size() == 1) {
      out.matched = true;
      out.resolution = makeRecognized(*direct[0], run, span);
      return out;
    }
    if (direct.size() > 1) {
      out.matched = true;
      out.resolution = makeAmbiguous(run, span, direct);
      return out;
    }
    const ExpressionParse parsed = parseUnitExpression(run);
    if (parsed.kind == ExpressionParseKind::Ambiguous) {
      out.matched = true;
      out.resolution = makeAmbiguous(run, span, parsed.ambiguous);
      return out;
    }
    if (parsed.kind == ExpressionParseKind::Ok) {
      out.matched = true;
      out.resolution = resolveParsedExpression(parsed.expression, run, span);
    }
    return out;
  }
  return resolveLegacyToken(run, span);
}

TokenResolution resolveTailToken(const std::string& token, const Suffix& span) {
  TokenResolution out;
  const std::string normalized = normalizeUnitToken(token);
  if (normalized == "-" || normalized == "\u2013" || normalized == "\u2014") {
    const auto& byUnit = byUnitIndex();
    const auto it = byUnit.find("1");
    if (it != byUnit.end()) {
      out.matched = true;
      out.resolution = makeRecognized(*it->second, normalized, span);
    }
    return out;
  }
  if (hasExpressionMarkers(token)) {
    const std::vector<const Entry*> direct = lookupSpelling(normalized);
    if (direct.size() == 1) {
      out.matched = true;
      out.resolution = makeRecognized(*direct[0], normalized, span);
      return out;
    }
    if (direct.size() > 1) {
      out.matched = true;
      out.resolution = makeAmbiguous(normalized, span, direct);
      return out;
    }
    const ExpressionParse parsed = parseUnitExpression(token);
    if (parsed.kind == ExpressionParseKind::Ambiguous) {
      out.matched = true;
      out.resolution = makeAmbiguous(normalized, span, parsed.ambiguous);
      return out;
    }
    if (parsed.kind == ExpressionParseKind::Ok) {
      out.matched = true;
      out.resolution = resolveParsedExpression(parsed.expression, normalized, span);
    }
    return out;
  }
  return resolveLegacyToken(token, span);
}

void splitTrailingExponent(const std::string& part, std::string* base, int* exponent) {
  std::string trial;
  int value = 0;
  if (splitSuperscriptExponent(part, &trial, &value)) {
    *base = trial;
    *exponent = value;
    return;
  }
  if (splitCaretExponent(part, &trial, &value)) {
    *base = trial;
    *exponent = value;
    return;
  }
  if (splitBareExponent(part, &trial, &value)) {
    *base = trial;
    *exponent = value;
    return;
  }
  *base = part;
  *exponent = 1;
}

bool isUnitMaterial(const std::string& part) {
  if (part.empty()) return false;
  if (isNumericToken(part)) return false;
  if (stopTokens().count(foldAscii(part)) != 0) return false;
  std::string base;
  int exponent = 1;
  splitTrailingExponent(part, &base, &exponent);
  if (base.empty()) return false;
  const std::string normalized = normalizeUnitToken(base);
  if (exactIndex().count(normalized) != 0) return true;
  if (foldedIndex().count(foldAscii(normalized)) != 0) return true;
  static const std::vector<std::string> kPrefixes = {"n", "\u00b5", "u", "m", "c",
                                                     "d", "h", "k", "M", "G"};
  for (const std::string& prefix : kPrefixes) {
    if (normalized.compare(0, prefix.size(), prefix) != 0) continue;
    if (normalized.size() == prefix.size()) continue;
    const std::string rest = normalizeUnitToken(normalized.substr(prefix.size()));
    if (rest.empty()) continue;
    if (exactIndex().count(rest) != 0) return true;
    if (foldedIndex().count(foldAscii(rest)) != 0) return true;
  }
  return false;
}

bool runHasTwoUnitTokens(const std::string& run) {
  int count = 0;
  size_t start = 0;
  for (size_t i = 0; i <= run.size(); ++i) {
    if (i == run.size() || run[i] == '_') {
      if (isUnitMaterial(run.substr(start, i - start))) ++count;
      start = i + 1;
    }
  }
  return count >= 2;
}

std::string canonicalGuardPart(const std::string& part, bool* material) {
  *material = false;
  if (!isUnitMaterial(part)) return "";
  *material = true;
  const std::vector<const Entry*> whole = lookup(part);
  if (whole.size() == 1) return whole[0]->unit;
  if (whole.size() > 1) return normalizeUnitToken(part);
  std::string base;
  int exponent = 1;
  splitTrailingExponent(part, &base, &exponent);
  const std::string normalizedBase = normalizeUnitToken(base);
  const std::vector<const Entry*> hits = lookup(normalizedBase);
  if (hits.size() == 1) return hits[0]->unit + exponentSuffix(exponent);
  return normalizedBase + exponentSuffix(exponent);
}

UnitCandidate compositeCandidate(const std::string& unit) {
  UnitCandidate candidate;
  if (candidateByUnit(unit, &candidate)) return candidate;
  candidate = UnitCandidate();
  candidate.unit = unit;
  candidate.scalar = false;
  return candidate;
}

// The first batch of the units audit: a long run was tried and dropped, and it holds at
// least two unit tokens — silently falling back to a short suffix (`ug_mL` → `mL`) turns
// the drop into a confident wrong unit. Say "confirm this" instead.
bool guardResolution(const std::string& run, const Suffix& span, UnitResolution* out) {
  if (!runHasTwoUnitTokens(run)) return false;
  std::vector<std::string> parts;
  size_t start = 0;
  for (size_t i = 0; i <= run.size(); ++i) {
    if (i == run.size() || run[i] == '_') {
      bool material = false;
      const std::string canonical = canonicalGuardPart(run.substr(start, i - start), &material);
      if (material) parts.push_back(canonical);
      start = i + 1;
    }
  }
  if (parts.size() < 2) return false;
  std::string product;
  for (const std::string& part : parts) {
    if (!product.empty()) product += "\u00b7";
    product += part;
  }
  std::string quotient = parts[0] + "/";
  for (size_t i = 1; i < parts.size(); ++i) {
    if (i > 1) quotient += "\u00b7";
    quotient += parts[i];
  }
  // Quotient first, matching web/src/core/units.ts: a concentration/rate header almost
  // always means the division reading.
  std::vector<UnitCandidate> candidates = {compositeCandidate(quotient),
                                           compositeCandidate(product)};
  *out = makeAmbiguousCandidates(run, span, candidates);
  return true;
}

std::string rtrimWhitespace(const std::string& s) {
  size_t end = s.size();
  while (end > 0) {
    if (isSpaceChar(s[end - 1])) {
      --end;
      continue;
    }
    if (end >= 2 && isNbspAt(s, end - 2)) {
      end -= 2;
      continue;
    }
    break;
  }
  return s.substr(0, end);
}

}  // namespace

std::string normalizeUnitToken(const std::string& raw) {
  // units.ts normalizeToken: trim, then U+03BC → U+00B5.
  std::string out = trimAscii(raw);
  const std::string greekMu = "\u03bc";
  const std::string microSign = "\u00b5";
  size_t pos = 0;
  while ((pos = out.find(greekMu, pos)) != std::string::npos) {
    out.replace(pos, greekMu.size(), microSign);
    pos += microSign.size();
  }
  return out;
}

UnitResolution resolveUnit(const std::string& annotation) {
  const std::string text = trimAscii(annotation);
  if (text.empty()) return makeUnknown("", nullptr);
  // Suffix spans are measured on the TRIMMED text, but rewriteUnitAnnotation splices the
  // ORIGINAL annotation — shift them back by the leading trim so the offsets line up and
  // the leading whitespace survives the rewrite instead of being swallowed. (The TS side
  // now shifts the same way, so the two resolvers agree on spans too.)
  const size_t lead = leadingTrimBytes(annotation);

  UnitResolution fromBracket;
  bool hasBracket = false;
  std::string head = text;
  BracketSuffix bracket;
  if (bracketSuffix(text, &bracket)) {
    head = rtrimWhitespace(text.substr(0, bracket.matchStart));
    const std::string inner = text.substr(bracket.innerStart, bracket.innerLength);
    const Suffix span{inner, lead + bracket.innerStart, lead + bracket.innerStart + bracket.innerLength};
    // An explicit bracket may be a registered spelling that contains an operator
    // (`[r/min]` → rpm); consult spellings before composing atoms, like the tail path.
    // Semantic collisions (`ms`, `mm`, `mw`, `ph`) still go through the ambiguity list
    // first: the exact spelling map is first-wins and would silently pick one reading.
    const std::string normalizedInner = normalizeUnitToken(inner);
    std::vector<const Entry*> direct;
    if (ambiguousTokens().count(foldAscii(normalizedInner)) == 0) {
      direct = lookupSpelling(normalizedInner);
    }
    if (direct.size() == 1) {
      fromBracket = makeRecognized(*direct[0], inner, span);
      hasBracket = true;
    } else if (direct.size() > 1) {
      fromBracket = makeAmbiguous(inner, span, direct);
      hasBracket = true;
    } else {
      const ExpressionParse parsed = parseUnitExpression(inner);
      if (parsed.kind == ExpressionParseKind::Ok) {
        fromBracket = resolveParsedExpression(parsed.expression, inner, span);
        hasBracket = true;
      } else if (parsed.kind == ExpressionParseKind::Ambiguous) {
        fromBracket = makeAmbiguous(inner, span, parsed.ambiguous);
        hasBracket = true;
      }
    }
  }

  struct Field {
    std::string text;
    size_t start = 0;
  };
  std::vector<Field> fields;
  {
    size_t start = 0;
    for (size_t i = 0; i <= head.size(); ++i) {
      if (i == head.size() || head[i] == '_') {
        fields.push_back({head.substr(start, i - start), start});
        start = i + 1;
      }
    }
  }

  UnitResolution fromSlot;
  bool hasSlot = false;
  std::string lastDroppedRun;
  Suffix lastDroppedSpan;
  bool hasLastDropped = false;
  for (long count = static_cast<long>(fields.size()); count >= 2; --count) {
    const size_t from = fields.size() - static_cast<size_t>(count);
    std::string run = fields[from].text;
    for (size_t k = from + 1; k < fields.size(); ++k) {
      run += "_";
      run += fields[k].text;
    }
    const Suffix span{run, lead + fields[from].start, lead + head.size()};
    const TokenResolution outcome = resolveRunToken(run, span);
    if (outcome.matched) {
      fromSlot = outcome.resolution;
      hasSlot = true;
      break;
    }
    lastDroppedRun = run;
    lastDroppedSpan = span;
    hasLastDropped = true;
  }

  // L4: the trailing single field, before the bracket-vs-suffix decision below — a header
  // such as `压力_MPa (bar)` states its suffix in that tail and must be compared with the
  // bracket, not silently outranked by it. The dropped-run guard outranks the tail.
  if (!hasSlot && fields.size() >= 2) {
    const Field& tailField = fields.back();
    if (!tailField.text.empty()) {
      const Suffix span{tailField.text, lead + tailField.start, lead + head.size()};
      if (hasLastDropped) {
        UnitResolution guard;
        if (guardResolution(lastDroppedRun, lastDroppedSpan, &guard)) {
          if (!hasBracket) return guard;
          if (fromBracket.state == UnitState::Ambiguous) {
            // The bracket itself has several readings; keep the guard's readings too.
            std::vector<UnitCandidate> reads = guard.candidates;
            for (const UnitCandidate& candidate : fromBracket.candidates) {
              bool present = false;
              for (const UnitCandidate& entry : reads) {
                if (entry.unit == candidate.unit) present = true;
              }
              if (!present) reads.push_back(candidate);
            }
            const Suffix whole{text, lead, lead + text.size()};
            return makeAmbiguousCandidates(text, whole, reads);
          }
          if (fromBracket.state != UnitState::Recognized) return fromBracket;
          // The bracket names one of the guarded readings → it confirms that reading.
          bool confirms = false;
          for (const UnitCandidate& candidate : guard.candidates) {
            if (candidate.unit == fromBracket.unit) confirms = true;
          }
          if (confirms) return fromBracket;
          // Otherwise the bracket disagrees with every guarded reading; ask instead of
          // silently preferring the bracket (TS parity with units.ts).
          std::vector<UnitCandidate> reads = guard.candidates;
          reads.push_back(
              {fromBracket.unit, fromBracket.dimension, fromBracket.factor, fromBracket.scalar});
          const Suffix whole{text, lead, lead + text.size()};
          return makeAmbiguousCandidates(text, whole, reads);
        }
      }
      const TokenResolution outcome = resolveTailToken(tailField.text, span);
      if (outcome.matched) {
        fromSlot = outcome.resolution;
        hasSlot = true;
      }
    }
  }

  // Two statements disagree (suffix vs bracket): ask, do not prefer silently.
  if (hasBracket && hasSlot && fromBracket.state == UnitState::Recognized &&
      fromSlot.state == UnitState::Recognized && fromBracket.unit != fromSlot.unit) {
    std::vector<UnitCandidate> reads = {
        {fromSlot.unit, fromSlot.dimension, fromSlot.factor, fromSlot.scalar},
        {fromBracket.unit, fromBracket.dimension, fromBracket.factor, fromBracket.scalar},
    };
    const Suffix whole{text, lead, lead + text.size()};
    return makeAmbiguousCandidates(text, whole, reads);
  }
  if (hasBracket) return fromBracket;
  if (hasSlot) return fromSlot;
  return makeUnknown("", nullptr);
}

bool candidateByUnit(const std::string& unit, UnitCandidate* out) {
  const auto& byUnit = byUnitIndex();
  const auto it = byUnit.find(unit);
  if (it != byUnit.end()) {
    if (out != nullptr) *out = toCandidate(*it->second);
    return true;
  }
  // Only an operator-bearing string is parsed here: a bare spelling such as `um` is not a
  // canonical unit id and must stay unresolvable by this lookup. TS parity.
  if (!hasExpressionMarkers(unit)) return false;
  const ExpressionParse parsed = parseUnitExpression(unit);
  if (parsed.kind != ExpressionParseKind::Ok) return false;
  const std::string key = expressionKey(parsed.expression.factors);
  UnitCandidate candidate;
  if (key.empty()) {
    const auto dim = byUnit.find("1");
    if (dim == byUnit.end()) return false;
    candidate = toCandidate(*dim->second);
  } else {
    const auto& index = expressionIndex();
    const auto row = index.find(key);
    if (row != index.end()) {
      candidate = toCandidate(*row->second);
    } else {
      candidate.unit = printExpression(parsed.expression);
      candidate.scalar = false;
    }
  }
  if (out != nullptr) *out = candidate;
  return true;
}

std::string rewriteUnitAnnotation(const std::string& annotation, const UnitResolution& resolution,
                                  const std::string& to) {
  if (!resolution.hasSpan || resolution.span.start > resolution.span.end ||
      resolution.span.end > annotation.size()) {
    // No unit suffix to replace: append the canonical target instead of guessing a position.
    return annotation.empty() ? to : annotation + "_" + to;
  }
  return annotation.substr(0, resolution.span.start) + to +
         annotation.substr(resolution.span.end);
}

// ── `builtin:unit-convert` ──────────────────────────────────────────────────────────────

namespace {

UnitConvertResult failConvert(const char* code, const std::string& name, const Json& value = Json()) {
  UnitConvertResult result;
  result.errorCode = code;
  if (!name.empty()) result.errorParams = Json::object({{name, value}});
  return result;
}

// One validated `params.targets` entry.
struct Target {
  size_t column = 0;
  UnitCandidate from;
  UnitCandidate to;
  UnitResolution annotationResolution;  // used to rewrite the output annotation
};

// Resolves `from` (explicit or from the annotation) and `to`, rejecting anything that is not a
// registered, convertible unit. Runs BEFORE any arithmetic, so a rejection cannot leave a
// half-converted table behind.
bool resolveTarget(const std::vector<Column>& input, const Json& spec, Target* target,
                   UnitConvertResult* error) {
  if (!spec.isObject()) {
    *error = failConvert("badSignatureParams", "name", Json(std::string("targets")));
    return false;
  }
  const Json* column = spec.find("column");
  if (column == nullptr || !column->isNumber()) {
    *error = failConvert("badSignatureParams", "name", Json(std::string("targets")));
    return false;
  }
  const double columnValue = column->asNumber();
  // A fractional or negative index is not a column; nor is a header-wide 2.0 typed as such.
  if (columnValue < 0 || columnValue != static_cast<double>(static_cast<int64_t>(columnValue)) ||
      static_cast<int64_t>(columnValue) >= static_cast<int64_t>(input.size())) {
    *error = failConvert("badSignatureParams", "name", Json(std::string("targets")));
    return false;
  }
  target->column = static_cast<size_t>(columnValue);

  // `to` must at least be a string before anything else is attempted.
  const Json* toParam = spec.find("to");
  if (toParam == nullptr || !toParam->isString()) {
    *error = failConvert("badSignatureParams", "name", Json(std::string("targets")));
    return false;
  }

  const Column& source = input[target->column];
  const Json* fromParam = spec.find("from");
  if (fromParam != nullptr && !fromParam->isNull()) {
    // An explicit `from` is the user's confirmation: it bypasses the annotation parse entirely,
    // which is exactly how an `ambiguous` header (`current_a`) becomes convertible.
    if (!fromParam->isString()) {
      *error = failConvert("badSignatureParams", "name", Json(std::string("targets")));
      return false;
    }
    if (!candidateByUnit(fromParam->asString(), &target->from)) {
      *error = failConvert("unknownUnit", "unit", Json(fromParam->asString()));
      return false;
    }
    if (!target->from.scalar) {
      *error = failConvert("unitNotScalar", "unit", Json(target->from.unit));
      return false;
    }
    // The annotation still has to be rewritten, so its own parse is kept (for the span).
    target->annotationResolution = resolveUnit(source.annotation);
  } else {
    const UnitResolution resolution = resolveUnit(source.annotation);
    if (resolution.state == UnitState::Unknown) {
      *error = failConvert("unitUnknown", "column",
                           Json(static_cast<int64_t>(target->column)));
      return false;
    }
    if (resolution.state == UnitState::Ambiguous) {
      *error = failConvert("unitAmbiguous", "column",
                           Json(static_cast<int64_t>(target->column)));
      error->errorParams.set("token", Json(resolution.token));
      return false;
    }
    // A recognised non-scalar annotation (°C/dB/HRC/AU) has no multiplicative conversion.
    if (!resolution.scalar) {
      *error = failConvert("unitNotScalar", "unit", Json(resolution.unit));
      error->errorParams.set("column", Json(static_cast<int64_t>(target->column)));
      return false;
    }
    (void)candidateByUnit(resolution.unit, &target->from);
    target->annotationResolution = resolution;
  }

  // Precedence (lock): the SOURCE unit is settled first, so `level_db -> Pa` reports
  // unitNotScalar (the dB column is the problem) instead of unitMismatch (which would blame the
  // pair). Only then is the target looked up and its scalar-ness checked.
  if (!candidateByUnit(toParam->asString(), &target->to)) {
    // Not in the registry at all. A registered-but-non-scalar target is unitNotScalar below —
    // `unknownUnit` is specifically "this name is not a unit we know".
    *error = failConvert("unknownUnit", "unit", Json(toParam->asString()));
    return false;
  }
  if (!target->to.scalar) {
    *error = failConvert("unitNotScalar", "unit", Json(target->to.unit));
    return false;
  }

  if (target->from.dimension != target->to.dimension) {
    // Never a silent conversion across dimensions: `MPa` and `kN` are both "a number", and
    // multiplying one into the other is how a pressure silently becomes a force.
    *error = failConvert("unitMismatch", "column", Json(static_cast<int64_t>(target->column)));
    error->errorParams.set("from", Json(target->from.unit));
    error->errorParams.set("to", Json(target->to.unit));
    return false;
  }
  return true;
}

}  // namespace

UnitConvertResult evaluateUnitConvert(const std::vector<Column>& input, const Json& params) {
  const Json* targetsParam = params.find("targets");
  if (targetsParam == nullptr) {
    return failConvert("badSignatureParams", "name", Json(std::string("targets")));
  }
  if (!targetsParam->isArray() || targetsParam->items().empty()) {
    // An empty list would be a card that does nothing; say so instead of emitting a copy.
    return failConvert("badSignatureParams", "name", Json(std::string("targets")));
  }
  if (input.empty()) {
    // No columns to address: any target is out of range, which `resolveTarget` reports.
    return failConvert("badSignatureParams", "name", Json(std::string("targets")));
  }

  // ── Step 1: validate every target before touching a number ──
  std::vector<Target> targets;
  size_t count = targetsParam->items().size();
  targets.resize(count);
  for (size_t i = 0; i < count; ++i) {
    UnitConvertResult error;
    if (!resolveTarget(input, targetsParam->items()[i], &targets[i], &error)) return error;
  }
  // The last entry for a column wins; earlier ones are redundant, never cumulative (converting
  // twice in one card is not a chained conversion, it is a typo).
  std::map<size_t, size_t> byColumn;
  for (size_t i = 0; i < targets.size(); ++i) byColumn[targets[i].column] = i;

  // ── Step 2: the output IS the input table ──
  // Same width, same row count, every untouched column byte-identical (values and annotation).
  // A pass-through column is never resolved: an unconfirmed `temp_c` must survive a card that
  // does not touch it.
  UnitConvertResult result;
  result.columns = input;
  for (const auto& kv : byColumn) {
    const Target& target = targets[kv.second];
    Column& out = result.columns[target.column];
    const Column& source = input[target.column];
    out.data.resize(source.data.size());
    // LOCKED evaluation order: two left-to-right operations per value.
    //   out = (value * factorFrom) / factorTo
    // Precomputing `factorFrom / factorTo` would change the rounding (ppm→ppb of 2 must be
    // 1999.9999999999998, not 2000), so the ratio is never formed and fast-math stays off.
    for (size_t r = 0; r < source.data.size(); ++r) {
      const double value = source.data[r];
      const double scaled = value * target.from.factor;
      out.data[r] = scaled / target.to.factor;
    }
    out.posName = source.posName;
    out.annotation = rewriteUnitAnnotation(source.annotation, target.annotationResolution,
                                           target.to.unit);
  }
  return result;
}

// ── Unit warnings (L1b) ────────────────────────────────────────────────────────────────

Json unitWarningToJson(const UnitWarning& warning) {
  return Json::object({{"code", Json(warning.code)},
                       {"left", Json(warning.left)},
                       {"right", Json(warning.right)},
                       {"op", Json(warning.op)}});
}

namespace {

// The unit of one direct column operand, or nullptr when the column proves nothing.
// `label` is the flattened display label ("Pos.1 pressure_kpa"); labelParsed() is the same
// splitter the summary / unit-convert cards use, so the checker reads the annotation the
// way every other card does instead of inventing a second header grammar.
const UnitResolution* provableUnit(const std::vector<std::string>& labels,
                                   const std::vector<UnitResolution>& resolutions,
                                   const std::vector<bool>& resolvable, int64_t column) {
  if (column < 0 || static_cast<size_t>(column) >= labels.size()) return nullptr;
  if (!resolvable[static_cast<size_t>(column)]) return nullptr;
  const UnitResolution& r = resolutions[static_cast<size_t>(column)];
  if (r.state != UnitState::Recognized) return nullptr;
  // Affine/log/empirical units register with an empty dimension: they are labels, not
  // quantities, so "°C + kPa" is provable of nothing. Comparing them would warn on every
  // temperature column.
  if (r.dimension.empty()) return nullptr;
  return &r;
}

}  // namespace

std::vector<UnitWarning> checkExpressionUnitWarnings(
    const std::string& expression, const std::vector<std::string>& columnLabels,
    const std::vector<AliasRange>& aliases) {
  std::vector<UnitWarning> warnings;
  std::vector<ExprEngine::OperandPair> pairs;
  try {
    pairs = ExprEngine::operandPairs(expression, columnLabels, aliases);
  } catch (const ExpressionError&) {
    // An expression that does not parse has no provable operands. The caller already turned
    // that failure into an error state; the checker must not raise a second one.
    return warnings;
  }

  // Resolve every column once: the same column usually appears in several operators, and
  // resolveUnit walks the suffix grammar each time.
  std::vector<UnitResolution> resolutions(columnLabels.size());
  std::vector<bool> resolvable(columnLabels.size(), false);
  for (size_t i = 0; i < columnLabels.size(); ++i) {
    std::string posName;
    std::string annotation;
    Matrix::labelParsed(columnLabels[i], &posName, &annotation);
    resolutions[i] = resolveUnit(annotation);
    resolvable[i] = !annotation.empty();
  }

  auto labelOf = [&columnLabels](int64_t column) -> const std::string& {
    return columnLabels[static_cast<size_t>(column)];
  };

  for (const auto& pair : pairs) {
    const UnitResolution* left = provableUnit(columnLabels, resolutions, resolvable, pair.leftColumn);
    const UnitResolution* right =
        provableUnit(columnLabels, resolutions, resolvable, pair.rightColumn);
    if (left == nullptr || right == nullptr) continue;
    if (left->dimension == right->dimension) continue;
    UnitWarning warning;
    warning.code = "unitMismatch";
    warning.left = labelOf(pair.leftColumn);
    warning.right = labelOf(pair.rightColumn);
    warning.op = pair.op;
    warnings.push_back(std::move(warning));
  }
  return warnings;
}

}  // namespace dc
