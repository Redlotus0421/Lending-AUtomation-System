import { describe, expect, it } from 'vitest'
import { penaltyNote, shareWithdrawal, unpaidAfter, type PenaltyTerms } from './shortfall'

const terms = (p: Partial<PenaltyTerms> = {}): PenaltyTerms => ({ penalty_enabled: true, penalty_type: 'percent_monthly', penalty_rate: 3, penalty_grace_days: 3, ...p })

describe('a withdrawal that is not enough', () => {
  it('pays the oldest due date first and leaves the rest unpaid', () => {
    expect(shareWithdrawal(3000, [
      { id: 'a', due: 2000, date: '2026-12-15' }, { id: 'b', due: 1500, date: '2026-11-30' }, { id: 'c', due: 800, date: null },
    ])).toEqual({ b: 1500, a: 1500, c: 0 })
  })
  it('pays everything when there is enough, never more than what is due', () => {
    expect(shareWithdrawal(9000, [{ id: 'a', due: 2000.1, date: '2026-12-15' }, { id: 'b', due: 1500.2, date: '2026-12-15' }])).toEqual({ a: 2000.1, b: 1500.2 })
  })
  it('keeps the given order for the same date, and adds up to the centavo', () => {
    const r = shareWithdrawal(100.1, [{ id: 'a', due: 33.37, date: '2026-12-15' }, { id: 'b', due: 33.37, date: '2026-12-15' }, { id: 'c', due: 50, date: '2026-12-15' }])
    expect(r).toEqual({ a: 33.37, b: 33.37, c: 33.36 })
  })
  it('nothing entered yet pays nothing', () => expect(shareWithdrawal(0, [{ id: 'a', due: 10, date: null }])).toEqual({ a: 0 }))
})

describe('what stays unpaid', () => {
  const items = [{ id: '1', due: 1000, date: '2026-11-30' }, { id: '2', due: 1000, date: '2026-12-15' }]
  it('is the remainder of the cutoff, dated by its oldest unpaid part', () => {
    expect(unpaidAfter(1200, items)).toEqual({ short: 800, date: '2026-12-15' })
    expect(unpaidAfter(1000, items, '2')).toEqual({ short: 1000, date: '2026-11-30' })
    expect(unpaidAfter(2000, items)).toEqual({ short: 0, date: null })
    expect(unpaidAfter(5000, items)).toEqual({ short: 0, date: null })
  })
})

describe('the penalty explained before posting', () => {
  it('monthly rate, inside and after the grace days', () => {
    expect(penaltyNote(800, '2026-12-15', terms(), '2026-12-15')).toBe('If it is not paid by Dec 18, 2026, a late penalty of 3% per month (about ₱24.00 a month) is added until it is paid.')
    expect(penaltyNote(800, '2026-12-15', terms(), '2026-12-18')).toContain('If it is not paid by Dec 18, 2026')
    expect(penaltyNote(800, '2026-12-15', terms(), '2026-12-19')).toBe('A late penalty of 3% per month (about ₱24.00 a month) is added to it until it is paid.')
  })
  it('daily, one-time and fixed penalties', () => {
    expect(penaltyNote(1000, '2026-12-15', terms({ penalty_type: 'percent_daily', penalty_rate: 0.5, penalty_grace_days: 0 }), '2026-12-15')).toContain('0.5% per day (about ₱5.00 a day)')
    expect(penaltyNote(1000, '2026-12-15', terms({ penalty_type: 'percent_once' }), '2026-12-15')).toContain('one-time late penalty of 3% (about ₱30.00)')
    expect(penaltyNote(1000, '2026-12-15', terms({ penalty_type: 'fixed', penalty_rate: '100' }), '2026-12-15')).toContain('one-time late penalty of ₱100.00')
    expect(penaltyNote(1000, '2026-12-15', terms({ penalty_type: 'fixed' }), '2027-01-05')).toContain('already included')
  })
  it('says so when the loan has no penalty', () => {
    expect(penaltyNote(1000, '2026-12-15', terms({ penalty_enabled: false }), '2026-12-15')).toContain('No late penalty is set')
  })
})
