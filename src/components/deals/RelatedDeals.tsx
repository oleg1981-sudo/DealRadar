import { DealCard } from './DealCard';
import { TrackViewItemList } from '@/components/analytics/TrackView';
import { gaItem } from '@/lib/analytics/items';
import type { NormalizedDeal } from '@/lib/providers/types';

/**
 * Crawlable related-deals grid for PDP internal linking (`T-SEO-7`) and
 * unavailable-deal conversion rescue. Expects pre-enriched deals so PDP
 * rendering stays cacheable via `unstable_cache`.
 */
export function RelatedDeals({
  deals,
  title,
  listName,
}: {
  deals: NormalizedDeal[];
  title: string;
  listName: string;
}) {
  if (deals.length === 0) return null;
  const headingId = `${listName}-heading`;

  return (
    <section
      aria-labelledby={headingId}
      data-block="related-deals"
      className="mt-10 border-t border-zinc-100 pt-8"
    >
      <h2 id={headingId} className="mb-4 text-lg font-semibold text-zinc-900">
        {title}
      </h2>
      <TrackViewItemList listName={listName} items={deals.map(gaItem)} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {deals.map((deal) => (
          <DealCard key={deal.productId} deal={deal} listName={listName} />
        ))}
      </div>
    </section>
  );
}
