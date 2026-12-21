/**
 * Groq-backed parser for pasted price lists.
 *
 * The admin pastes a marketing-style Arabic message ("السعر 1480 الف",
 * grouped headers, commission lines, availability notes); the model returns
 * `{ id, price }` pairs for the warehouse products it recognises, always as a
 * full integer price. Results are validated against the supplied products, so
 * the model can never invent an id or a price outside sane bounds.
 */

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';

// `GROQ_MODEL` lets the warehouse switch models from the Vercel dashboard without a
// deploy; the default is the strongest general Arabic model on Groq's free tier.
export const configuredModel = () => (process.env.GROQ_MODEL || '').trim() || DEFAULT_GROQ_MODEL;

export const PRICE_SYSTEM_PROMPT = `You convert a pasted Arabic/English price list into price updates for one warehouse.

Rules:
- Only use ids from the product list. Never invent an id.
- Match by meaning, not spelling: ignore emojis, marketing words, colours and transliteration differences (ساعه = ساعة, Smart = سمارت, Sm401 = SM401).
- A model code (SM401, T900, A58, G9, W26, NST, VGR, PTZ, X9d...) decides the match when present.
- The price is the number tied to the product name, usually after "بسعر" / "السعر" / 👉.
- Arabic price forms must be converted to the full integer: "1480 الف" = 1480000, "580الف" = 580000, "125الف" = 125000, "2مليون و400الف" = 2400000, "1.5 مليون" = 1500000.
- Ignore commission ("عموله 30الف"), stock notes ("متوفر في الخرطوم فقط"), headers, and capacities or model numbers ("سعه 20الف", "48فولت", "32 بوصة") unless that number is the price.
- A line may hold several products; a product may span several lines.
- If the same product appears twice, keep the last price.
- Only return matches you are confident about. Never map a line to a different product just to return something.
- Return JSON only: {"matches":[{"id":21,"price":240000,"name":"<text fragment>"}],"unmatched":["<line>"]}`;

function buildUserPrompt(text, products) {
  const catalog = products
    .map((product) => `${product.id}\t${product.name}\t${product.price}`)
    .join('\n');
  return `Products (id\tname\tcurrent price):\n${catalog}\n\nPasted text:\n"""\n${text}\n"""`;
}

function coerceMatches(rawMatches, products) {
  const byId = new Map(products.map((product) => [Number(product.id), product]));
  const result = [];
  const seen = new Set();

  (Array.isArray(rawMatches) ? rawMatches : []).forEach((item) => {
    const id = Number(item && item.id);
    const price = Math.round(Number(item && item.price));
    if (!byId.has(id) || seen.has(id)) return;
    if (!Number.isFinite(price) || price <= 0 || price > 1e10) return;
    seen.add(id);
    result.push({
      id,
      price,
      name: byId.get(id).name,
      source: item && item.name ? String(item.name).slice(0, 200) : undefined
    });
  });

  return result;
}

/**
 * @returns {Promise<{matches: Array<{id:number, price:number, name:string}>, model: string}>}
 */
export async function matchPricesWithGroq({
  text,
  products,
  apiKey,
  model = configuredModel(),
  fetchImpl = fetch,
  timeoutMs = 25000
}) {
  if (!apiKey) throw new Error('GROQ_API_KEY_MISSING');
  if (!text || !products || products.length === 0) throw new Error('EMPTY_INPUT');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(GROQ_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        // A full 300-product paste can exceed 2048 tokens and come back truncated,
        // which silently drops the JSON and falls back to the local parser.
        max_tokens: 4096,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: PRICE_SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(text, products) }
        ]
      })
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`GROQ_HTTP_${response.status}: ${detail.slice(0, 200)}`);
    }

    const payload = await response.json();
    const content = payload && payload.choices && payload.choices[0]
      && payload.choices[0].message && payload.choices[0].message.content;
    if (!content) throw new Error('GROQ_EMPTY_RESPONSE');

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      const start = content.indexOf('{');
      const end = content.lastIndexOf('}');
      if (start === -1 || end <= start) throw new Error('GROQ_BAD_JSON');
      parsed = JSON.parse(content.slice(start, end + 1));
    }

    return { matches: coerceMatches(parsed.matches, products), model };
  } finally {
    clearTimeout(timer);
  }
}
