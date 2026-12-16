import { describe, it, expect } from 'vitest';
import { evaluateChairFit } from './chair-specs';

describe('evaluateChairFit calculator', () => {
  it('filters low-clearance desks accurately (62 cm clears compact armrests, rejects 65 cm minimums)', () => {
    const res = evaluateChairFit({ deskClearanceCm: 62, userHeightCm: 170, deskDepthCm: 70 });
    const kirin = res.find((r) => r.spec.id === 'colamy-kirin')!;
    const m6 = res.find((r) => r.spec.id === 'autofull-m6')!;
    expect(kirin.fitsUnderDesk).toBe(true);
    expect(m6.fitsUnderDesk).toBe(false);
    expect(res[0].fitsUnderDesk).toBe(true);
  });

  it('scores tall-user ergonomics favorably on larger-frame chairs when desk clearance is high', () => {
    const res = evaluateChairFit({ deskClearanceCm: 72, userHeightCm: 190, deskDepthCm: 80 });
    const m6 = res.find((r) => r.spec.id === 'autofull-m6')!;
    expect(m6.fitsUnderDesk).toBe(true);
    expect(m6.heightMatch).toBe(true);
    expect(m6.depthFit).toBe(true);
  });
});
