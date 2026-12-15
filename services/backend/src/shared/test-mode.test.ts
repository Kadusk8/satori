import { describe, expect, it } from 'vitest'
import { isBlockedByTestMode } from './test-mode.js'

const cfg = 'T1=62999350398'

describe('isBlockedByTestMode', () => {
  it('sem configuração, nunca bloqueia', () => {
    expect(isBlockedByTestMode('T1', '5562911112222', undefined)).toBe(false)
  })
  it('libera o número de teste (com 55 e com ou sem o 9º dígito)', () => {
    expect(isBlockedByTestMode('T1', '5562999350398', cfg)).toBe(false)
    expect(isBlockedByTestMode('T1', '556299350398', cfg)).toBe(false)
  })
  it('bloqueia outros números do tenant', () => {
    expect(isBlockedByTestMode('T1', '5562911112222', cfg)).toBe(true)
    expect(isBlockedByTestMode('T1', null, cfg)).toBe(true)
  })
  it('não afeta outros tenants', () => {
    expect(isBlockedByTestMode('T2', '5562911112222', cfg)).toBe(false)
  })
})
