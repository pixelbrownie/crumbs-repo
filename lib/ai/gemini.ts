import { GoogleGenAI } from '@google/genai';
import { type AnalyzeProductInput, type ProductAnalysis, ProductAnalysisSchema } from './types';

const CANDIDATE_GEMINI_MODELS = [
  process.env.GEMINI_MODEL,
  'gemini-2.5-flash',
  'gemini-2.0-flash',
  'gemini-flash-latest',
].filter(Boolean) as string[];

export async function analyzeWithGemini(
  input: AnalyzeProductInput
): Promise<ProductAnalysis> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured');
  }

  const genAI = new GoogleGenAI({ apiKey });

  const customList = (input.customCategories || [])
    .map((c) => c.trim().toLowerCase())
    .filter(
      (c) =>
        c &&
        !['all', 'clothes', 'shoes & accessories', 'home & living', 'tools & tech', 'misc'].includes(
          c
        )
    );

  const customRules =
    customList.length > 0
      ? `\n- USER'S CUSTOM BOARDS (ONLY pick one of these if the product genuinely belongs to that specific board's theme! Never force an unrelated item into a custom board):\n` +
        customList.map((c) => `  * "${c}"`).join('\n')
      : '';

  const allowedCategoriesList = [
    'clothes',
    'shoes & accessories',
    'home & living',
    'tools & tech',
    'misc',
    ...customList,
  ];

  const prompt = `You are a discerning visual moodboard curator and product taxonomist.
Examine the product image FIRST with high visual scrutiny.
Use the product title, URL, and page metadata only as secondary hints.

CLASSIFICATION RULES:
- category: Pick EXACTLY one from the standard categories below (or one of the user's explicit custom boards ONLY if it clearly fits that custom board). Do NOT invent new categories:
  * "clothes": all apparel and garments—tops, t-shirts, shirts, blouses, kurtis, co-ord sets, hoodies, sweatshirts, sweaters, knitwear, jackets, coats, dresses, skirts, pants, trousers, jeans, shorts, swimwear, lingerie.
  * "shoes & accessories": ALL footwear (shoes, sneakers, heels, flats, boots, sandals, loafers, mules, slides), plus bags, handbags, totes, backpacks, wallets, jewelry (necklaces, rings, earrings, bracelets), watches, sunglasses, hats, belts, scarves. (Do NOT put beauty, skincare, or deodorant here.)
  * "home & living": furniture, home decor, lighting/lamps, candles, ceramics, tableware, glassware, bedding, pillows, rugs, kitchenware, mugs/tumblers.
  * "tools & tech": electronics and hardware ONLY—headphones, speakers, keyboards, mice, laptops, phones, phone cases, chargers, cameras, desk electronics, tech gadgets. (Do NOT put paper notebooks, magazines, books, or fabric swatches here.)
  * "misc": books, magazines, paper notebooks/stationery, art prints, skincare/beauty/fragrance/personal care, fabric swatches, collectibles, gifts, and anything that does not clearly fit the 4 categories above.${customRules}

- brand: Extract ONLY if visually branded or explicitly specified in metadata/title; otherwise set to null.
- price: Extract numeric price ONLY if explicitly stated in title/metadata (strip currency symbols like $, ₹, Rs.); otherwise null.
- colors: 1 to 3 dominant, plain lowercase color names (e.g. ["sand", "charcoal"], ["olive"]).
- materials: Materials visible or stated (e.g. ["wool", "linen", "terracotta", "leather", "aluminum"]).
- aesthetic: 1 to 3 distinct aesthetic vibes (e.g. ["minimalist", "brutalist", "vintage", "y2k", "cottagecore", "scandinavian"]).
- tags: 5 to 10 lowercase, hyphen-free search tags describing silhouette, finish, use, and mood.
- confidence: Number between 0.0 and 1.0 reflecting your certainty.

Product Title: "${input.title || 'Untitled item'}"
Product URL: "${input.productUrl || ''}"
${input.pageMeta?.brand ? `Brand hint: "${input.pageMeta.brand}"` : ''}
${input.pageMeta?.price ? `Price hint: "${input.pageMeta.price}"` : ''}

Respond with valid JSON conforming to this schema:
{
  "item_type": "string",
  "category": ${allowedCategoriesList.map((c) => `"${c}"`).join(' | ')},
  "brand": "string" | null,
  "price": number | null,
  "colors": ["string"],
  "materials": ["string"],
  "aesthetic": ["string"],
  "tags": ["string"],
  "confidence": number
}`;

  const contents: unknown[] = [];
  if (input.imageBytes && input.imageBytes.length > 0) {
    const base64 = Buffer.isBuffer(input.imageBytes)
      ? input.imageBytes.toString('base64')
      : Buffer.from(input.imageBytes).toString('base64');
    const mimeType = input.mimeType || 'image/jpeg';
    contents.push({
      inlineData: {
        mimeType,
        data: base64,
      },
    });
  }
  contents.push(prompt);

  let lastError: Error | null = null;

  for (const model of CANDIDATE_GEMINI_MODELS) {
    try {
      const response = await genAI.models.generateContent({
        model,
        contents: contents as unknown as string,
        config: {
          responseMimeType: 'application/json',
        },
      });

      const text = response.text?.trim() || '';
      const parsed = JSON.parse(text);
      if (typeof parsed.category === 'string') {
        parsed.category = parsed.category.toLowerCase().trim();
      }
      const validated = ProductAnalysisSchema.parse(parsed);
      return validated;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // try next candidate model
    }
  }

  throw lastError || new Error('Gemini failed to analyze product');
}
