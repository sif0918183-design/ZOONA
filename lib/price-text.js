/**
 * Deterministic helpers for turning a pasted Arabic price list into
 * `{ id, price }` updates for one warehouse. Used as the offline fallback
 * behind the Groq parser, and as the safety net for the `name👉price` format.
 *
 * The parser is deliberately conservative: it only matches when the product
 * name sits on the same line as the price, so an ambiguous line is reported
 * as unmatched instead of silently repricing the wrong product.
 */

const ARABIC_DIGITS = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9'
};

const DIACRITICS = /[\u064B-\u0652\u0670\u0640]/g;
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B00}-\u{2BFF}]/gu;

export function toAsciiDigits(value) {
  return String(value == null ? '' : value).replace(/[٠-٩۰-۹]/g, (d) => ARABIC_DIGITS[d] || d);
}

/** Lowercases, strips diacritics/emoji/punctuation and unifies Arabic letters. */
export function normalizeName(value) {
  return toAsciiDigits(value)
    .toLowerCase()
    .replace(EMOJI, ' ')
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[^a-z0-9\u0621-\u064A]+/g, ' ')
    .trim();
}

const MULTIPLIERS = { 'الف': 1000, 'آلاف': 1000, 'k': 1000, 'مليون': 1e6, 'm': 1e6, 'مليار': 1e9 };

function multiplierOf(word) {
  return word ? MULTIPLIERS[word] || 1 : 1;
}

/**
 * Parses one Arabic price expression into a full integer.
 * "1480 الف" -> 1480000, "2مليون و400الف" -> 2400000, "1.5 مليون" -> 1500000.
 */
// Amounts keep their decimal separator, so this normalizer must not strip it.
function normalizeAmountText(value) {
  return toAsciiDigits(value)
    .toLowerCase()
    .replace(EMOJI, ' ')
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^0-9a-z\u0621-\u064A.,\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseAmount(raw) {
  const text = normalizeAmountText(raw);
  if (!text) return null;

  const compound = text.match(/(\d+(?:[.,]\d+)?)\s*مليون\s*(?:و\s*)?(\d+(?:[.,]\d+)?)?\s*(الف|آلاف)?/);
  if (compound && /مليون/.test(text)) {
    const millions = Number(compound[1].replace(',', '.'));
    const rest = compound[2] ? Number(compound[2].replace(',', '.')) * (compound[3] ? 1000 : 1) : 0;
    const total = Math.round(millions * 1e6 + rest);
    return total > 0 ? total : null;
  }

  const simple = text.match(/(\d+(?:[.,]\d+)?)\s*(مليار|مليون|آلاف|الف|k|m)?/);
  if (!simple) return null;

  const value = Number(simple[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;

  const total = Math.round(value * multiplierOf(simple[2]));
  return total > 0 ? total : null;
}

const COMMISSION = /(?:عمول(?:ة|ه)|عموله|عمولة)\s*:?\s*\d+(?:[.,]\d+)?\s*(?:مليار|مليون|آلاف|الف|k|m)?/g;

export function stripCommission(line) {
  return String(line).replace(COMMISSION, ' ');
}

const PRICE_CUE = /(بسعر|بسعره|السعر|سعر|بـ|ب\s|👉|=>|=|:)/;

/**
 * Finds the amount that most likely is the product price in one line.
 * Cue words such as "بسعر" win over a bare trailing number.
 */
export function extractPrice(line) {
  const text = normalizeName(stripCommission(line));
  const matches = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(مليار|مليون|آلاف|الف|k|m)?/g)];
  if (!matches.length) return null;

  let best = null;
  matches.forEach((match, index) => {
    const amount = parseAmount(match[0]);
    if (!amount) return;
    const before = text.slice(Math.max(0, match.index - 10), match.index);
    const after = text.slice(match.index + match[0].length).trim();
    let score = 0;
    if (PRICE_CUE.test(before)) score += 3;
    if (index === matches.length - 1) score += 1;
    if (!after) score += 1;
    if (/(سعه|سعة|فولت|بوصه|بوصة|واط|ملي امبير|الف ملي امبير)/.test(before)) score -= 3;
    if (!best || score >= best.score) best = { amount, score, index };
  });

  return best ? best.amount : null;
}

/** Name fragment of a line: everything before the price cue / 👉 separator. */
export function extractName(line) {
  const arrow = line.indexOf('👉');
  if (arrow > -1) return line.slice(0, arrow);

  const normalized = normalizeName(line);
  const cue = normalized.search(/(بسعر|السعر|سعر)/);
  if (cue > 0) return line.slice(0, Math.max(0, line.length - normalized.length + cue));

  const firstNumber = line.search(/[0-9٠-٩]/);
  return firstNumber > 0 ? line.slice(0, firstNumber) : line;
}

function tokensOf(value) {
  return normalizeName(value).split(' ').filter((token) => token.length >= 2);
}

function dice(a, b) {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) {
    const gram = a.slice(i, i + 2);
    bigrams.set(gram, (bigrams.get(gram) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const gram = b.slice(i, i + 2);
    const count = bigrams.get(gram) || 0;
    if (count > 0) {
      bigrams.set(gram, count - 1);
      hits += 1;
    }
  }
  return (2 * hits) / (a.length + b.length - 2);
}

/**
 * Model codes such as SM401, T900, A58, G9 are the strongest signal. A token
 * counts only when it mixes letters and digits, so sizes ("32") and amounts
 * ("20الف") never act as a model code.
 */
function modelTokens(value) {
  return tokensOf(value).filter((token) => (
    /\d/.test(token)
    && /[a-z\u0621-\u064A]/.test(token)
    && !/(الف|آلاف|مليون|مليار)$/.test(token)
  ));
}

export function nameScore(a, b) {
  const left = normalizeName(a);
  const right = normalizeName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;

  const leftTokens = new Set(tokensOf(a));
  const rightTokens = new Set(tokensOf(b));
  let shared = 0;
  leftTokens.forEach((token) => { if (rightTokens.has(token)) shared += 1; });
  const union = new Set([...leftTokens, ...rightTokens]).size || 1;
  const jaccard = shared / union;

  const leftModels = modelTokens(a);
  const rightModels = modelTokens(b);
  const sharedModel = leftModels.some((token) => rightModels.includes(token));

  let score = Math.max(jaccard, dice(left, right) * 0.9);
  if (sharedModel) score = Math.max(score, 0.75 + 0.2 * (shared / union));
  return Math.min(score, 0.99);
}

/**
 * Best product for a name, or null when the result is not clearly the winner.
 */
export function matchProduct(rawName, products, { minScore = 0.45, minGap = 0.08 } = {}) {
  let best = null;
  let second = 0;

  (products || []).forEach((product) => {
    const score = nameScore(rawName, product.name);
    if (!best || score > best.score) {
      second = best ? best.score : second;
      best = { product, score };
    } else if (score > second) {
      second = score;
    }
  });

  if (!best || best.score < minScore) return null;
  if (second && best.score - second < minGap) return null;
  return best;
}

/**
 * Parses a whole pasted list. Returns matches plus the lines it refused to
 * apply, so the admin can see exactly what was ignored.
 */
export function parsePriceList(text, products) {
  const matches = [];
  const unmatched = [];
  const seen = new Map();

  String(text || '').split('\n').forEach((rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    const price = extractPrice(line);
    if (!price) {
      unmatched.push(line);
      return;
    }

    const namePart = extractName(line);
    const match = matchProduct(namePart, products);
    if (!match) {
      unmatched.push(line);
      return;
    }

    seen.set(match.product.id, { id: match.product.id, price, name: match.product.name, score: match.score });
  });

  seen.forEach((value) => matches.push(value));
  return { matches, unmatched };
}
