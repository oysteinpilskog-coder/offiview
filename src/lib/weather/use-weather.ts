'use client'

import { useEffect, useState } from 'react'

export interface WeatherSnapshot {
  tempC: number
  code: number
}

// Modulnivå-cache så samme (lat,lng) på samme TV-side ikke henter to
// ganger samtidig. Hver oppføring har et tidsstempel og blir foreldet
// etter CLIENT_TTL_MS — tidligere levde cachen hele sesjonen, så en
// kiosk som sto på i dagevis viste temperaturen fra da siden ble lastet.
const CLIENT_TTL_MS = 15 * 60 * 1000
// Mislykket henting (null) prøves igjen raskere, ellers ble ett nett-
// hikke liggende som «ingen vær» resten av sesjonen.
const NULL_TTL_MS = 2 * 60 * 1000
// Hvor ofte en montert komponent sjekker om dataene er foreldet.
const POLL_MS = 5 * 60 * 1000

interface CacheEntry {
  snap: WeatherSnapshot | null
  ts: number
}

const memCache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<WeatherSnapshot | null>>()

function key(lat: number, lng: number): string {
  return `${lat.toFixed(2)},${lng.toFixed(2)}`
}

function isFresh(entry: CacheEntry | undefined): entry is CacheEntry {
  if (!entry) return false
  const ttl = entry.snap ? CLIENT_TTL_MS : NULL_TTL_MS
  return Date.now() - entry.ts < ttl
}

async function fetchWeather(lat: number, lng: number): Promise<WeatherSnapshot | null> {
  try {
    const res = await fetch(`/api/weather?lat=${lat}&lng=${lng}`, { cache: 'no-store' })
    if (res.status === 204) return null
    if (!res.ok) return null
    const json = (await res.json()) as WeatherSnapshot
    if (typeof json.tempC !== 'number' || typeof json.code !== 'number') return null
    return json
  } catch {
    return null
  }
}

function load(k: string, lat: number, lng: number): Promise<WeatherSnapshot | null> {
  let promise = inFlight.get(k)
  if (!promise) {
    promise = fetchWeather(lat, lng).then(result => {
      const prev = memCache.get(k)
      // Stale-while-error: behold siste gode verdi hvis ny henting feiler,
      // men merk den som «null-fersk» så vi prøver igjen snart.
      if (result) memCache.set(k, { snap: result, ts: Date.now() })
      else if (prev?.snap) memCache.set(k, { snap: prev.snap, ts: Date.now() - CLIENT_TTL_MS + NULL_TTL_MS })
      else memCache.set(k, { snap: null, ts: Date.now() })
      inFlight.delete(k)
      return result ?? prev?.snap ?? null
    })
    inFlight.set(k, promise)
  }
  return promise
}

/**
 * Sett en server-prefetched seed inn i klient-cachen før hvilken som
 * helst `useWeather`-komponent monterer. Brukes av `DashboardClient`
 * etter at server-komponenten har gitt oss `initialWeather`-mappen —
 * da rendres første frame med ferdig vær uten å vente på et fetch.
 *
 * Skriver kun nøkler som mangler eller er foreldet, så et ferskere
 * live-fetch ikke overstyres av eldre seed-data.
 */
export function seedWeatherCache(snapshots: Record<string, WeatherSnapshot>): void {
  for (const [k, snap] of Object.entries(snapshots)) {
    if (!isFresh(memCache.get(k))) memCache.set(k, { snap, ts: Date.now() })
  }
}

/**
 * useWeather(lat, lng) — returnerer { tempC, code } eller null mens vi
 * laster / ved feil. Konsumeren forventes å rendre `null` når hooken
 * gir `null`, så TV-en aldri viser delvis lastet UI.
 *
 * Henter på nytt når cachen er foreldet (sjekkes hvert POLL_MS), så
 * en TV som står på over tid følger med på været.
 *
 * Argumentene kan være `null`/`undefined` — da returnerer hooken `null`
 * uten å fetche, slik at kall-siden kan kalle hooken ubetinget (Reglene
 * for Hooks krever stabile kall-rekkefølge).
 */
export function useWeather(
  lat: number | null | undefined,
  lng: number | null | undefined
): WeatherSnapshot | null {
  const has = typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
  const k = has ? key(lat as number, lng as number) : null
  const initial = k ? memCache.get(k)?.snap ?? null : null
  const [snap, setSnap] = useState<WeatherSnapshot | null>(initial)

  useEffect(() => {
    if (!has || !k) return
    let cancelled = false

    const refresh = () => {
      const entry = memCache.get(k)
      if (entry) setSnap(entry.snap)
      if (isFresh(entry)) return
      load(k, lat as number, lng as number).then(result => {
        if (!cancelled) setSnap(result)
      })
    }

    refresh()
    const id = setInterval(refresh, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [has, k, lat, lng])

  return snap
}
