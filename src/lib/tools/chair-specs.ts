export interface ChairSpec {
  id: string;
  name: string;
  brand: string;
  searchQuery: string;
  seatHeightMinCm: number;
  seatHeightMaxCm: number;
  armrestMinCm: number;
  armrestMaxCm: number;
  seatDepthCm: number;
  totalWidthCm: number;
  maxWeightKg: number;
  recommendedMinHeightCm: number;
  recommendedMaxHeightCm: number;
  notesDe: string;
}

export interface ChairFitInput {
  deskClearanceCm: number;
  userHeightCm: number;
  deskDepthCm: number;
}

export interface ChairFitResult {
  spec: ChairSpec;
  fitsUnderDesk: boolean;
  clearanceDeltaCm: number;
  ergoSeatMatch: boolean;
  heightMatch: boolean;
  depthFit: boolean;
  score: number;
}

export const CHAIR_SPECS: ChairSpec[] = [
  {
    id: 'autofull-c3',
    name: 'AutoFull C3 Ergonomic Gaming Chair',
    brand: 'AutoFull',
    searchQuery: 'AutoFull C3',
    seatHeightMinCm: 44,
    seatHeightMaxCm: 52,
    armrestMinCm: 62,
    armrestMaxCm: 76,
    seatDepthCm: 50,
    totalWidthCm: 68,
    maxWeightKg: 136,
    recommendedMinHeightCm: 158,
    recommendedMaxHeightCm: 185,
    notesDe: 'Kompakte Armlehnen passen bereits unter viele Standard-Schreibtische ab 63 cm Unterkante.',
  },
  {
    id: 'autofull-m6',
    name: 'AutoFull M6 Ultra Ergonomic Chair',
    brand: 'AutoFull',
    searchQuery: 'AutoFull M6',
    seatHeightMinCm: 46,
    seatHeightMaxCm: 55,
    armrestMinCm: 65,
    armrestMaxCm: 80,
    seatDepthCm: 52,
    totalWidthCm: 71,
    maxWeightKg: 160,
    recommendedMinHeightCm: 165,
    recommendedMaxHeightCm: 195,
    notesDe: 'Verstellbare 6D-Armlehnen und breite Sitzfläche für längere Home-Office-Sessions.',
  },
  {
    id: 'autofull-g7',
    name: 'AutoFull G7 Pro Ergonomic',
    brand: 'AutoFull',
    searchQuery: 'AutoFull G7',
    seatHeightMinCm: 45,
    seatHeightMaxCm: 54,
    armrestMinCm: 64,
    armrestMaxCm: 78,
    seatDepthCm: 51,
    totalWidthCm: 70,
    maxWeightKg: 150,
    recommendedMinHeightCm: 162,
    recommendedMaxHeightCm: 192,
    notesDe: 'Belüfteter Netzrücken mit tiefenverstellbarer Lordosenstütze.',
  },
  {
    id: 'colamy-atlas',
    name: 'COLAMY Atlas High-Back Mesh Office Chair',
    brand: 'COLAMY',
    searchQuery: 'COLAMY Atlas',
    seatHeightMinCm: 45,
    seatHeightMaxCm: 55,
    armrestMinCm: 61,
    armrestMaxCm: 77,
    seatDepthCm: 51,
    totalWidthCm: 69,
    maxWeightKg: 136,
    recommendedMinHeightCm: 165,
    recommendedMaxHeightCm: 195,
    notesDe: 'Sitztiefenverstellung und weit absenkbare Armlehnen ab 61 cm Unterbauhöhe.',
  },
  {
    id: 'colamy-kirin',
    name: 'COLAMY Kirin Compact Ergonomic',
    brand: 'COLAMY',
    searchQuery: 'COLAMY Kirin',
    seatHeightMinCm: 43,
    seatHeightMaxCm: 51,
    armrestMinCm: 60,
    armrestMaxCm: 74,
    seatDepthCm: 47,
    totalWidthCm: 65,
    maxWeightKg: 125,
    recommendedMinHeightCm: 152,
    recommendedMaxHeightCm: 180,
    notesDe: 'Besonders geringe Mindesthöhe für flache Tische und kleinere Personen.',
  },
];

export function evaluateChairFit(input: ChairFitInput, specs: ChairSpec[] = CHAIR_SPECS): ChairFitResult[] {
  const idealSeatHeight = input.userHeightCm * 0.255;

  return specs
    .map((spec) => {
      const clearanceDeltaCm = Number((input.deskClearanceCm - spec.armrestMinCm).toFixed(1));
      const fitsUnderDesk = clearanceDeltaCm >= 1;
      const ergoSeatMatch = idealSeatHeight >= spec.seatHeightMinCm - 1 && idealSeatHeight <= spec.seatHeightMaxCm + 1;
      const heightMatch =
        input.userHeightCm >= spec.recommendedMinHeightCm && input.userHeightCm <= spec.recommendedMaxHeightCm;
      const depthFit = input.deskDepthCm >= spec.seatDepthCm + 8;
      const score = (fitsUnderDesk ? 2 : 0) + (ergoSeatMatch ? 1 : 0) + (heightMatch ? 1 : 0) + (depthFit ? 1 : 0);

      return {
        spec,
        fitsUnderDesk,
        clearanceDeltaCm,
        ergoSeatMatch,
        heightMatch,
        depthFit,
        score,
      };
    })
    .sort((a, b) => Number(b.fitsUnderDesk) - Number(a.fitsUnderDesk) || b.score - a.score || b.clearanceDeltaCm - a.clearanceDeltaCm);
}
