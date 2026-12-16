import { describe, expect, it } from 'vitest'
import { detectAudience, formatBusinessHours } from './tools.js'

describe('detectAudience', () => {
  it('reconhece público feminino e masculino na fala do cliente', () => {
    expect(detectAudience('conjunto menina')).toBe('female')
    expect(detectAudience('Camiseta Feminina')).toBe('female')
    expect(detectAudience('roupa de menino')).toBe('male')
    expect(detectAudience('bermuda masculina')).toBe('male')
  })

  it('sem gênero, ou com os dois, não filtra', () => {
    expect(detectAudience('camiseta polo')).toBeNull()
    expect(detectAudience('conjunto menino e menina')).toBeNull()
    expect(detectAudience('')).toBeNull()
  })

  it('não confunde palavras que só contêm o termo', () => {
    expect(detectAudience('pequenina')).toBeNull()
  })
})

describe('formatBusinessHours', () => {
  it('formata dias habilitados em ordem, ignorando dias sem horário', () => {
    const result = formatBusinessHours({
      mon: { enabled: true, start: '08:00', end: '18:00' },
      tue: { enabled: true, start: '08:00', end: '18:00' },
      sat: { enabled: false, start: '', end: '' },
      sun: undefined,
    })
    expect(result).toBe('Seg: 08:00–18:00 | Ter: 08:00–18:00')
  })

  it('retorna "Não configurado" quando nenhum dia está habilitado', () => {
    expect(formatBusinessHours({ sun: undefined })).toBe('Não configurado')
  })
})
