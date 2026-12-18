import { DealCard } from './DealCard';
import { TrackViewItemList } from '@/components/analytics/TrackView';
import { gaItem } from '@/lib/analytics/items';
import { enrichDealCards } from '@/lib/db/deal-index.repo';
import { toDealCardData } from '@/lib/deals/card-data';
import { isEmailDeliveryConfigured } from '@/lib/email/config';
import { resolveCardVouchers } from '@/lib/offers/card-vouchers';
import type { NormalizedDeal } from '@/lib/providers/types';

/** Responsive grid per spec: 1 col mobile, 2 tablet, 3–4 desktop.
 *  `listName` labels the GA4 view_item_list impression (the CTR denominator)
 *  and joins with select_item's item_list_name on CTA click.
 *  Async on purpose: the grid is the single server-side spot every card list
 *  flows through, so one batch price-history read plus one verified-voucher
 *  resolution here covers home/category/search without per-page plumbing, and
 *  the explicit card projection keeps heavy row fields out of the client payload. */
export async function DealGrid({ deals, listName = 'grid' }: { deals: NormalizedDeal[]; listName?: string }) {
  const [enriched, vouchers] = await Promise.all([enrichDealCards(deals), resolveCardVouchers(deals)]);
  const alertsAvailable = isEmailDeliveryConfigured();
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      <TrackViewItemList listName={listName} items={enriched.map(gaItem)} />
      {enriched.map((deal, i) => (
        // Mark the first row (up to 4 cols on xl) as priority for LCP.
        <DealCard
          key={deal.productId}
          deal={toDealCardData(deal, vouchers.get(deal.productId) ?? null)}
          priority={i < 4}
          listName={listName}
          alertsAvailable={alertsAvailable}
        />
      ))}
    </div>
  );
}
