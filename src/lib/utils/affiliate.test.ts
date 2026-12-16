import { describe, it, expect } from 'vitest';
import { buildSubId, decodeSubId, decorateAffiliateUrl, resolvePostbackProductId } from './affiliate';

describe('sub-id round-trip (lossless)', () => {
  const ids = [
    'kelkoo:12345',
    'awin:abc-123.x',          // separators that the old encoder corrupted
    'tradedoubler:SKU_99',     // underscore inside the id
    'strackr:Größe-42',        // non-ASCII
    'dummyjson:de:678',        // multiple colons
  ];

  for (const productId of ids) {
    it(`recovers ${productId} exactly`, () => {
      const sub = buildSubId('DE', 'home-garden', productId);
      const decoded = decodeSubId(sub);
      expect(decoded).not.toBeNull();
      expect(decoded!.productId).toBe(productId);
      expect(decoded!.country).toBe('DE');
      expect(decoded!.category).toBe('home-garden');
    });
  }

  it('encodes an absent productId as null', () => {
    const decoded = decodeSubId(buildSubId('FR', 'electronics'));
    expect(decoded?.productId).toBeNull();
  });

  it('returns null for foreign / malformed sub-ids', () => {
    expect(decodeSubId('')).toBeNull();
    expect(decodeSubId('someoneelse_DE_x_6b')).toBeNull();
    expect(decodeSubId('dealradar_DE_x')).toBeNull(); // too few fields
    expect(decodeSubId('dealradar_DE_x_zz')).toBeNull(); // non-hex tail
  });
});

describe('decorateAffiliateUrl', () => {
  it('appends the network sub-id param for a known source and clickref2 fallback for AWIN', () => {
    const out = decorateAffiliateUrl({
      shopUrl: 'https://shop.example/p/1',
      source: 'awin',
      country: 'DE',
      category: 'electronics',
      productId: 'awin:42',
    });
    const u = new URL(out);
    expect(u.searchParams.has('clickref')).toBe(true);
    expect(u.searchParams.get('clickref2')).toBe('awin:42');
    // The decorated sub-id round-trips back to the original productId.
    expect(decodeSubId(u.searchParams.get('clickref')!)?.productId).toBe('awin:42');
  });

  it('leaves the URL untouched for an unknown source', () => {
    const url = 'https://shop.example/p/1';
    expect(decorateAffiliateUrl({
      shopUrl: url,
      source: 'unknown-net',
      country: 'DE',
      category: 'electronics',
      productId: 'x:1',
    })).toBe(url);
  });

  it('returns the input unchanged when the URL is invalid', () => {
    expect(decorateAffiliateUrl({ shopUrl: 'not a url', source: 'awin' })).toBe('not a url');
  });
});

describe('resolvePostbackProductId', () => {
  it('prefers clickref2 on 50-char AWIN truncation even when truncated hex decodes to valid UTF-8', () => {
    const pid = 'awin:45548727302';
    for (const cat of ['pets', 'toys', 'sports', 'beauty', 'health', 'travel', 'automotive', 'food-grocery']) {
      const truncated = buildSubId('DE', cat, pid).slice(0, 50);
      expect(resolvePostbackProductId(truncated, pid), cat).toBe(pid);
    }
  });

  it('rejects malformed UTF-8 hex tails in decodeSubId', () => {
    expect(decodeSubId('dealradar_DE_health_fffe')).toBeNull();
  });
});
