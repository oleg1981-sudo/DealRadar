'use client';

/**
 * Client-side location state. Initialized from the SSR cookie value (passed by
 * the locale layout). On first visit (no stored location) it shows the
 * GeoConsentPrompt; consent → browser geolocation, dismiss/deny → IP fallback.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  defaultLocation, LOCATION_COOKIE, parseLocationCookie, persistLocation,
  readStoredLocation, resolveViaBrowser, resolveViaIp, type ResolvedLocation,
} from '@/lib/geo/resolve';

function readCookieLocation(): ResolvedLocation | null {
  if (typeof document === 'undefined') return null;
  const escaped = LOCATION_COOKIE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`));
  return match ? parseLocationCookie(match[1]) : null;
}

interface LocationContextValue {
  location: ResolvedLocation;
  setLocation: (loc: ResolvedLocation) => void;
  /** True while the first-visit consent prompt should be visible. */
  needsGeoConsent: boolean;
  grantGeoConsent: () => Promise<void>;
  dismissGeoConsent: () => Promise<void>;
}

const LocationContext = createContext<LocationContextValue | null>(null);

export function LocationProvider({
  initial = null,
  children,
}: {
  initial?: ResolvedLocation | null;
  children: ReactNode;
}) {
  const [location, setLocationState] = useState<ResolvedLocation>(initial ?? defaultLocation());
  const [needsGeoConsent, setNeedsGeoConsent] = useState(false);

  // Resolve client-side after mount so LocaleLayout never reads cookies() and
  // CDN-cached PDPs never embed the first visitor's location cookie.
  useEffect(() => {
    if (initial) return;
    const fromCookie = readCookieLocation();
    if (fromCookie) {
      setLocationState(fromCookie);
      return;
    }
    const stored = readStoredLocation();
    if (stored) {
      setLocationState(stored);
      persistLocation(stored); // re-sync cookie in case it expired
    } else {
      setNeedsGeoConsent(true);
    }
  }, [initial]);

  const setLocation = (loc: ResolvedLocation) => {
    setLocationState(loc);
    persistLocation(loc);
    // Location scoping happens server-side → refresh server components.
    window.location.reload();
  };

  const finishWith = async (loc: ResolvedLocation | null) => {
    setNeedsGeoConsent(false);
    const resolved = loc ?? (await resolveViaIp()) ?? defaultLocation();
    setLocationState(resolved);
    persistLocation(resolved);
    window.location.reload();
  };

  return (
    <LocationContext.Provider
      value={{
        location,
        setLocation,
        needsGeoConsent,
        grantGeoConsent: async () => finishWith(await resolveViaBrowser()),
        dismissGeoConsent: async () => finishWith(null),
      }}
    >
      {children}
    </LocationContext.Provider>
  );
}

export function useLocation(): LocationContextValue {
  const ctx = useContext(LocationContext);
  if (!ctx) throw new Error('useLocation must be used inside <LocationProvider>');
  return ctx;
}
