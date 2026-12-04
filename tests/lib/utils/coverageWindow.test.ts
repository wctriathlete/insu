import { describe, it, expect } from 'vitest'
import { coverageFor, coverageDays, isBusinessDay } from '@/lib/utils/coverageWindow'

// Market-local time is permanently UTC-6 (see lib/utils/marketDay.ts):
// local = UTC − 6h, so 13:00Z is 07:00 local.
const AM = { start: '07:00:00', end: '10:00:00' }
const PM = { start: '17:00:00', end: '20:00:00' }

describe('coverageFor — corridor windows', () => {
  it('paid well before the AM window: covers today\'s window', () => {
    // 05:00 local, window opens 07:00 → 2h ahead of the 60-min cutoff
    expect(coverageFor('2026-07-12T11:00:00Z', 1, AM)).toEqual({
      start: '2026-07-12T13:00:00.000Z',
      end: '2026-07-12T16:00:00.000Z',
      days: ['2026-07-12'],
    })
  })

  it('paid inside the 60-min cutoff: starts at tomorrow\'s window', () => {
    // 06:30 local, window opens in 30 min → too close
    expect(coverageFor('2026-07-12T12:30:00Z', 1, AM).days).toEqual(['2026-07-13'])
  })

  it('exactly 60 min before the window still covers it', () => {
    expect(coverageFor('2026-07-12T12:00:00Z', 1, AM).days).toEqual(['2026-07-12'])
  })

  it('paid mid-jam: never covers the window in progress', () => {
    // 08:00 local, inside 07–10
    expect(coverageFor('2026-07-12T14:00:00Z', 1, AM)).toEqual({
      start: '2026-07-13T13:00:00.000Z',
      end: '2026-07-13T16:00:00.000Z',
      days: ['2026-07-13'],
    })
  })

  it('a 1-day position covers exactly ONE window (was two)', () => {
    expect(coverageFor('2026-07-12T14:00:00Z', 1, AM).days).toHaveLength(1)
  })

  it('a 7-day position covers exactly seven consecutive windows', () => {
    const c = coverageFor('2026-07-12T17:00:00Z', 7, AM)
    expect(c.days).toEqual(['2026-07-13', '2026-07-14', '2026-07-15', '2026-07-16', '2026-07-17', '2026-07-18', '2026-07-19'])
    expect(c.end).toBe('2026-07-19T16:00:00.000Z')
  })

  it('PM window: paid after it closes rolls to the next local day across UTC midnight', () => {
    // 03:00Z Jul 13 = 21:00 Jul 12 local
    expect(coverageFor('2026-07-13T03:00:00Z', 1, PM)).toEqual({
      start: '2026-07-13T23:00:00.000Z',
      end: '2026-07-14T02:00:00.000Z',
      days: ['2026-07-13'],
    })
  })

  it('accepts HH:MM window times', () => {
    expect(coverageFor('2026-07-12T11:00:00Z', 1, { start: '07:00', end: '10:00' }).days).toEqual(['2026-07-12'])
  })
})

describe('coverageFor — no window (flood, air, fuel)', () => {
  it('covers T full local days starting tomorrow', () => {
    // 10:00 local Jul 12
    expect(coverageFor('2026-07-12T16:00:00Z', 3, null)).toEqual({
      start: '2026-07-13T06:00:00.000Z',
      end: '2026-07-16T06:00:00.000Z',
      days: ['2026-07-13', '2026-07-14', '2026-07-15'],
    })
  })

  it('a late-evening purchase still starts the next local day, not the next UTC day', () => {
    // 23:30 local Jul 12 = 05:30Z Jul 13
    expect(coverageFor('2026-07-13T05:30:00Z', 1, null).days).toEqual(['2026-07-13'])
  })
})

describe('coverageDays', () => {
  it('lists the windows of a stored corridor coverage', () => {
    const c = coverageFor('2026-07-12T17:00:00Z', 3, AM)
    expect(coverageDays(c.start, c.end)).toEqual(c.days)
  })

  it('treats end as exclusive for day-based coverage', () => {
    const c = coverageFor('2026-07-12T16:00:00Z', 2, null)
    expect(coverageDays(c.start, c.end)).toEqual(c.days)
  })

  it('shows the two windows a legacy mid-window 1-day position really covered', () => {
    // Bought 08:00 local: the rest of today's window and tomorrow's until 08:00
    expect(coverageDays('2026-07-12T14:00:00Z', '2026-07-13T14:00:00Z', AM)).toEqual(['2026-07-12', '2026-07-13'])
  })

  it('skips a window that closed before a legacy position began', () => {
    // Bought 12:00 local: today's 07–10 window had passed
    expect(coverageDays('2026-07-12T18:00:00Z', '2026-07-13T18:00:00Z', AM)).toEqual(['2026-07-13'])
  })
})

// 2026-12-04 is a Friday; 12-05/06 the weekend.
describe('business-day coverage (terms v2)', () => {
  it('knows weekdays from weekends', () => {
    expect(['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'].map(isBusinessDay)).toEqual([true, false, false, true])
  })

  it('bought Friday after the PM window: the first window is Monday', () => {
    // Fri 21:00 local
    const c = coverageFor('2026-12-05T03:00:00Z', 1, PM, { businessDays: true })
    expect(c.days).toEqual(['2026-12-07'])
    expect(c.start).toBe('2026-12-07T23:00:00.000Z')
  })

  it('5 windows bought Wednesday morning skip the weekend', () => {
    // Wed 05:00 local, before the AM window
    const c = coverageFor('2026-12-02T11:00:00Z', 5, AM, { businessDays: true })
    expect(c.days).toEqual(['2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08'])
    expect(c.end).toBe('2026-12-08T16:00:00.000Z')
  })

  it('reading a stored interval back drops the weekend it spans', () => {
    const c = coverageFor('2026-12-02T11:00:00Z', 5, AM, { businessDays: true })
    expect(coverageDays(c.start, c.end, AM, { businessDays: true })).toEqual(c.days)
    expect(coverageDays(c.start, c.end, AM)).toHaveLength(7)
  })

  it('calendar coverage is unchanged without the option', () => {
    expect(coverageFor('2026-12-05T03:00:00Z', 1, PM).days).toEqual(['2026-12-05'])
  })
})
