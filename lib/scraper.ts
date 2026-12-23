import { isSafePublicUrl } from './security';

export interface ScrapedProductData {
  title: string | null;
  brand: string | null;
  price: string | null;
  sourceDomain: string;
  imageCandidates: string[];
}

const DISALLOWED_IMAGE_SUBSTRINGS = [
  'favicon',
  'logo',
  'icon',
  'sprite',
  'avatar',
  'badge',
  'tracking',
  '1x1',
  'pixel',
  '.svg',
  'spinner',
  'loader',
  'banner',
  'placeholder',
  'blank',
];

export function normalizeAppProductUrl(rawUrl: string): string {
  let target = rawUrl.trim();

  // 1. Myntra app mailers or product URLs
  // e.g. https://www.myntra.com/mailers/lip-balm/dot-&-key/.../19620546/buy -> https://www.myntra.com/19620546
  const myntraMatch = target.match(/myntra\.com\/(?:.*\/)?(\d{6,12})(?:\/buy)?(?:\?|$)/i);
  if (myntraMatch) {
    return `https://www.myntra.com/${myntraMatch[1]}`;
  }

  // 2. Amazon ASIN
  const amazonMatch = target.match(/amazon\.[a-z.]+\/.*?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if (amazonMatch) {
    const domainMatch = target.match(/(amazon\.[a-z.]+)/i);
    const domain = domainMatch ? domainMatch[1] : 'amazon.com';
    return `https://www.${domain}/dp/${amazonMatch[1]}`;
  }

  // 3. Ajio product
  const ajioMatch = target.match(/ajio\.com\/.*?(?:\/p\/|\/item\/)(\d+)/i);
  if (ajioMatch) {
    return `https://www.ajio.com/p/${ajioMatch[1]}`;
  }

  return target;
}

const CRAWLER_HEADERS: Record<string, string> = {
  'User-Agent': 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const DESKTOP_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept:
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Upgrade-Insecure-Requests': '1',
};

const MOBILE_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

function cleanHtmlTitle(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchWithRedirects(
  startUrl: string,
  headers: Record<string, string>
): Promise<Response | null> {
  let fetchUrl = startUrl;
  let redirectCount = 0;

  while (redirectCount < 4) {
    redirectCount++;
    const response = await fetch(fetchUrl, {
      signal: AbortSignal.timeout(8000),
      redirect: 'manual',
      headers,
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (location) {
        if (location.startsWith('intent:')) {
          const fallbackMatch = location.match(/browser_fallback_url=([^;]+)/);
          if (fallbackMatch) {
            fetchUrl = decodeURIComponent(fallbackMatch[1]);
            continue;
          }
          break;
        } else if (location.startsWith('http://') || location.startsWith('https://')) {
          const nextUrl = normalizeAppProductUrl(location);
          if (!isSafePublicUrl(nextUrl)) return null;
          fetchUrl = nextUrl;
          continue;
        }
      }
    }

    return response;
  }

  return null;
}

async function tryShopifyJsonFallback(url: string, sourceDomain: string): Promise<ScrapedProductData | null> {
  try {
    const u = new URL(url);
    if (!u.pathname.includes('/products/')) return null;
    const jsonUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}.json`;
    if (!isSafePublicUrl(jsonUrl)) return null;

    const res = await fetch(jsonUrl, {
      headers: { Accept: 'application/json', 'User-Agent': DESKTOP_HEADERS['User-Agent'] },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      product?: { title?: string; vendor?: string; images?: Array<{ src?: string }> };
    };
    const imgs = (data?.product?.images || [])
      .map((i) => i.src)
      .filter((s): s is string => typeof s === 'string' && isSafePublicUrl(s));
    if (imgs.length === 0) return null;

    return {
      title: data.product?.title ? cleanHtmlTitle(data.product.title) : null,
      brand: data.product?.vendor ? cleanHtmlTitle(data.product.vendor) : null,
      price: null,
      sourceDomain,
      imageCandidates: imgs,
    };
  } catch {
    return null;
  }
}

async function tryMicrolinkFallback(url: string, sourceDomain: string): Promise<ScrapedProductData | null> {
  try {
    const apiUrl = `https://api.microlink.io?url=${encodeURIComponent(url)}`;
    const res = await fetch(apiUrl, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      status?: string;
      data?: { title?: string; publisher?: string; image?: { url?: string } };
    };
    const rawTitle = json?.data?.title ? cleanHtmlTitle(json.data.title) : null;
    if (rawTitle && /site maintenance|access denied|attention required|just a moment|robot check/i.test(rawTitle)) {
      return null;
    }
    const imgUrl = json?.data?.image?.url;
    if (!imgUrl || !isSafePublicUrl(imgUrl)) return null;
    return {
      title: rawTitle,
      brand: json?.data?.publisher ? cleanHtmlTitle(json.data.publisher) : null,
      price: null,
      sourceDomain,
      imageCandidates: [imgUrl],
    };
  } catch {
    return null;
  }
}

async function tryAntiBotScraperFallback(url: string, sourceDomain: string): Promise<ScrapedProductData | null> {
  // Optional ScrapingBee / Firecrawl support for Akamai/Cloudflare-protected stores (e.g. Myntra, Zara, Amazon)
  const firecrawlKey = process.env.FIRECRAWL_API_KEY?.trim();
  if (firecrawlKey) {
    try {
      const res = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${firecrawlKey}`,
        },
        body: JSON.stringify({ url, formats: ['html'], onlyMainContent: false }),
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          data?: { metadata?: { title?: string; ogImage?: string; siteName?: string } };
        };
        const ogImage = json?.data?.metadata?.ogImage;
        if (ogImage && isSafePublicUrl(ogImage)) {
          return {
            title: json.data?.metadata?.title ? cleanHtmlTitle(json.data.metadata.title) : null,
            brand: json.data?.metadata?.siteName ? cleanHtmlTitle(json.data.metadata.siteName) : null,
            price: null,
            sourceDomain,
            imageCandidates: [ogImage],
          };
        }
      }
    } catch {
      // fall through
    }
  }

  const scrapingBeeKey = process.env.SCRAPINGBEE_API_KEY?.trim();
  if (scrapingBeeKey) {
    try {
      const apiUrl = `https://app.scrapingbee.com/api/v1/?api_key=${encodeURIComponent(scrapingBeeKey)}&url=${encodeURIComponent(url)}&render_js=true&premium_proxy=true`;
      const res = await fetch(apiUrl, { signal: AbortSignal.timeout(15000) });
      if (res.ok) {
        const html = await res.text();
        const ogImg =
          html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
          html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1];
        const ogTitle =
          html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
          html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
        if (ogImg && isSafePublicUrl(ogImg)) {
          return {
            title: ogTitle ? cleanHtmlTitle(ogTitle) : null,
            brand: null,
            price: null,
            sourceDomain,
            imageCandidates: [ogImg],
          };
        }
      }
    } catch {
      // fall through
    }
  }

  return null;
}

export async function scrapeProductPage(
  url: string
): Promise<ScrapedProductData> {
  const normalizedUrl = normalizeAppProductUrl(url);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    return {
      title: null,
      brand: null,
      price: null,
      sourceDomain: 'unknown',
      imageCandidates: [],
    };
  }

  const sourceDomain = parsedUrl.hostname.replace(/^www\./, '');

  if (!isSafePublicUrl(normalizedUrl)) {
    return {
      title: null,
      brand: null,
      price: null,
      sourceDomain,
      imageCandidates: [],
    };
  }

  try {
    const isSocialMedia =
      parsedUrl.hostname.includes('instagram.com') ||
      parsedUrl.hostname.includes('threads.net') ||
      parsedUrl.hostname.includes('tiktok.com');

    const headerProfiles = isSocialMedia
      ? [CRAWLER_HEADERS, MOBILE_HEADERS]
      : [DESKTOP_HEADERS, CRAWLER_HEADERS, MOBILE_HEADERS];

    let res: Response | null = null;
    for (const headers of headerProfiles) {
      try {
        const candidateRes = await fetchWithRedirects(normalizedUrl, headers);
        if (candidateRes && candidateRes.ok) {
          res = candidateRes;
          break;
        }
      } catch {
        // Try next header profile
      }
    }

    if (!res || !res.ok) {
      const shopify = await tryShopifyJsonFallback(normalizedUrl, sourceDomain);
      if (shopify) return shopify;

      const microlink = await tryMicrolinkFallback(normalizedUrl, sourceDomain);
      if (microlink) return microlink;

      const antiBot = await tryAntiBotScraperFallback(normalizedUrl, sourceDomain);
      if (antiBot) return antiBot;

      return {
        title: null,
        brand: null,
        price: null,
        sourceDomain,
        imageCandidates: [],
      };
    }

    // Read up to 768KB of HTML for rich metadata
    const reader = res.body?.getReader();
    let html = '';
    if (reader) {
      const decoder = new TextDecoder();
      let bytesRead = 0;
      while (bytesRead < 768 * 1024) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        bytesRead += value.byteLength;
        html += decoder.decode(value, { stream: true });
      }
      reader.cancel();
    } else {
      html = (await res.text()).slice(0, 768 * 1024);
    }

    const imageCandidates: string[] = [];
    let title: string | null = null;
    let brand: string | null = null;
    let price: string | null = null;

    // Helper to collect images safely
    const addImage = (src?: string | null) => {
      if (!src) return;
      const clean = src.replace(/&amp;/g, '&').trim();
      if (clean && !imageCandidates.includes(clean)) {
        imageCandidates.push(clean);
      }
    };

    // 1. JSON-LD Extraction (supports standard, arrays, and @graph segments)
    const jsonLdMatches = html.matchAll(
      /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    );

    for (const match of jsonLdMatches) {
      try {
        const rawJson = JSON.parse(match[1]);
        const entries: Record<string, unknown>[] = [];

        if (Array.isArray(rawJson)) {
          entries.push(...rawJson);
        } else if (rawJson && typeof rawJson === 'object') {
          if (Array.isArray(rawJson['@graph'])) {
            entries.push(...rawJson['@graph']);
          } else {
            entries.push(rawJson);
          }
        }

        for (const item of entries) {
          const type = String(item['@type'] || '').toLowerCase();
          if (
            type.includes('product') ||
            type.includes('itempage') ||
            type.includes('offer')
          ) {
            if (item.name && !title) title = String(item.name).trim();

            if (item.brand && !brand) {
              brand =
                typeof item.brand === 'object' && item.brand !== null
                  ? String((item.brand as any).name || '')
                  : String(item.brand);
            }

            if (item.offers && !price) {
              const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers;
              if (offer && offer.price) {
                price = `${offer.priceCurrency || '$'}${offer.price}`;
              }
            }

            if (item.image) {
              const imgs = Array.isArray(item.image) ? item.image : [item.image];
              for (const img of imgs) {
                const imgUrl = typeof img === 'object' && img !== null ? (img as any).url : String(img);
                addImage(imgUrl);
              }
            }
          }
        }
      } catch {
        // Skip unparseable JSON-LD
      }
    }

    // 2. OpenGraph / Twitter meta tags
    const ogImage =
      html.match(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::secure_url)?["']/i)?.[1];
    addImage(ogImage);

    const twitterImage =
      html.match(/<meta[^>]+name=["']twitter:image(?::src)?["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image(?::src)?["']/i)?.[1];
    addImage(twitterImage);

    const linkImage = html.match(/<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i)?.[1];
    addImage(linkImage);

    // 3. E-Commerce Specific Gallery Attributes (Myntra, Zara, Shopify, Amazon)
    // Matches high-resolution image zoom and original sources
    const galleryMatches = html.matchAll(
      /<img[^>]+(?:data-zoom-image|data-original|data-high-res-src|data-large_image|data-src)=["']([^"']+\.(?:jpg|jpeg|png|webp|avif)[^"']*)["']/gi
    );
    for (const gMatch of galleryMatches) {
      if (gMatch[1] && !gMatch[1].startsWith('data:')) {
        addImage(gMatch[1]);
      }
    }

    // Amazon dynamic image dictionary: data-a-dynamic-image="{'url': [w,h]}"
    const amazonDynamicMatches = html.matchAll(/data-a-dynamic-image=["']({[^"']+})["']/gi);
    for (const match of amazonDynamicMatches) {
      try {
        const decoded = JSON.parse(match[1].replace(/&quot;/g, '"'));
        for (const imgUrl of Object.keys(decoded)) {
          addImage(imgUrl);
        }
      } catch {
        // Skip unparseable dynamic image attribute
      }
    }

    // Myntra Product State: window.__myx = {"pdpData":{...}}
    const myxMatch = html.match(/window\.__myx\s*=\s*({[\s\S]*?});?<\/script>/i);
    if (myxMatch) {
      try {
        const myx = JSON.parse(myxMatch[1]);
        const pdp = myx.pdpData;
        if (pdp) {
          if (pdp.name && !title) title = pdp.name;
          if (pdp.brand?.name && !brand) brand = pdp.brand.name;
          if (pdp.price?.discounted && !price) price = `INR ${pdp.price.discounted}`;
          const albums = pdp.media?.albums || [];
          for (const album of albums) {
            for (const img of album.images || []) {
              if (img.imageURL) addImage(img.imageURL);
              if (img.src) addImage(img.src);
            }
          }
        }
      } catch {
        // Skip unparseable Myntra state
      }
    }

    // Universal script & JSON image URL scanner (Flipkart, Ajio, Zara, Shopify, SSENSE)
    const scriptImages = html.matchAll(
      /["'](https?:\/\/[^"'\s\\]+\.(?:jpg|jpeg|png|webp|avif)(?:\?[^"'\s\\]*)?)["']/gi
    );
    for (const sMatch of scriptImages) {
      const cand = sMatch[1].replace(/\\u002F/g, '/').replace(/\\\//g, '/');
      const lower = cand.toLowerCase();
      if (
        !DISALLOWED_IMAGE_SUBSTRINGS.some((sub) => lower.includes(sub)) &&
        (lower.includes('product') ||
          lower.includes('asset') ||
          lower.includes('media') ||
          lower.includes('image') ||
          lower.includes('myntassets') ||
          lower.includes('ssl-images-amazon') ||
          lower.includes('flixcart') ||
          lower.includes('zara') ||
          lower.includes('ajio'))
      ) {
        addImage(cand);
      }
    }

    // 4. Title & Brand Fallbacks
    if (!title) {
      const ogTitle =
        html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1];
      if (ogTitle) {
        title = ogTitle.trim();
      } else {
        const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
        if (titleTag) title = titleTag.trim();
      }
    }

    if (!brand) {
      const ogSiteName =
        html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
        html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i)?.[1];
      if (ogSiteName) brand = ogSiteName.trim();
    }

    // 5. Clean Title (strip site suffixes like " | Myntra", " - Buy Online at Zara")
    if (parsedUrl.hostname.includes('instagram.com') && title) {
      if (title.includes('on Instagram:')) {
        const parts = title.split(/on Instagram:\s*/i);
        if (!brand || brand.toLowerCase() === 'instagram') {
          brand = parts[0]
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, '&')
            .replace(/&#39;/g, "'")
            .replace(/&#064;/g, '@')
            .trim();
        }
        const rawCaption = parts[1] || '';
        let cleanCaption = rawCaption
          .replace(/^["“&quot;]+/, '')
          .replace(/["”&quot;]+$/, '')
          .replace(/&quot;/g, '"')
          .replace(/&amp;/g, '&')
          .replace(/&#39;/g, "'")
          .trim();
        
        // Strip trailing hashtag block
        cleanCaption = cleanCaption.replace(/(\s*#[\w.-]+)+$/g, '').trim();
        // Use first non-empty line as product title if multiline
        const firstLine = cleanCaption.split('\n').map((l) => l.trim()).filter(Boolean)[0];
        title = firstLine || cleanCaption;
      }
    } else if (title) {
      title = cleanHtmlTitle(title)
        .replace(/\s*([|•–—-])\s*(Myntra|Zara|Amazon|Flipkart|Ajio|ASOS|SSENSE|Nykaa|H&M|Uniqlo|Urbanic).*$/i, '')
        .trim();
    }

    // 6. Resolve relative URLs & filter out low-quality/icon images
    const resolvedCandidates = Array.from(new Set(imageCandidates))
      .map((img) => {
        try {
          // Handle protocol-relative URLs (e.g. //assets.myntassets.com/...)
          if (img.startsWith('//')) {
            return `https:${img}`;
          }
          return new URL(img, url).toString();
        } catch {
          return null;
        }
      })
      .filter((img): img is string => {
        if (!img) return false;
        if (!isSafePublicUrl(img)) return false;
        const lower = img.toLowerCase();
        return !DISALLOWED_IMAGE_SUBSTRINGS.some((sub) => lower.includes(sub));
      });

    if (resolvedCandidates.length === 0) {
      const shopify = await tryShopifyJsonFallback(normalizedUrl, sourceDomain);
      if (shopify) {
        return {
          title: title || shopify.title,
          brand: brand || shopify.brand,
          price,
          sourceDomain,
          imageCandidates: shopify.imageCandidates,
        };
      }
      const microlink = await tryMicrolinkFallback(normalizedUrl, sourceDomain);
      if (microlink) {
        return {
          title: title || microlink.title,
          brand: brand || microlink.brand,
          price,
          sourceDomain,
          imageCandidates: microlink.imageCandidates,
        };
      }
      const antiBot = await tryAntiBotScraperFallback(normalizedUrl, sourceDomain);
      if (antiBot) {
        return {
          title: title || antiBot.title,
          brand: brand || antiBot.brand,
          price,
          sourceDomain,
          imageCandidates: antiBot.imageCandidates,
        };
      }
    }

    if (title && /site maintenance|access denied|attention required|just a moment|robot check/i.test(title)) {
      title = null;
    }

    return {
      title,
      brand,
      price,
      sourceDomain,
      imageCandidates: resolvedCandidates,
    };
  } catch (err) {
    console.warn(`[lib/scraper] Scraping failed for ${url}:`, err);
    return {
      title: null,
      brand: null,
      price: null,
      sourceDomain,
      imageCandidates: [],
    };
  }
}
