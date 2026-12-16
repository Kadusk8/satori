import { describe, expect, it } from 'vitest'
import { galleryClosingText, shouldReplaceDeferredImage, stripImagePlaceholders } from './turn-guards.js'

describe('shouldReplaceDeferredImage', () => {
  it('remove o marcador "[tem imagem]" e a promessa de foto', () => {
    expect(stripImagePlaceholders('1. **Marvel**: Confortável. Vou te enviar a imagem 👇\n   [tem imagem]\n\n2. **Zara**')).toBe('1. **Marvel**: Confortável.\n\n2. **Zara**')
    expect(stripImagePlaceholders('🖼️ [tem imagem — use send_product_image com id: 1] ok')).toBe('ok')
  })
  it('primeira foto do turno sempre vale', () => {
    expect(shouldReplaceDeferredImage(false, 'zara', null)).toBe(true)
    expect(shouldReplaceDeferredImage(false, 'zara', 'bermuda')).toBe(true)
  })
  it('foto seguinte só substitui se for o top da busca mais recente', () => {
    expect(shouldReplaceDeferredImage(true, 'bermuda', 'bermuda')).toBe(true)
    expect(shouldReplaceDeferredImage(true, 'peruanas', 'zara')).toBe(false)
    expect(shouldReplaceDeferredImage(true, 'gola-polo', 'zara')).toBe(false)
  })
  it('sem busca no turno, não troca a foto já escolhida', () => {
    expect(shouldReplaceDeferredImage(true, 'zara', null)).toBe(false)
  })
})

describe('stripImagePlaceholders', () => {
  it('remove marcadores de imagem/foto escritos como texto', () => {
    expect(stripImagePlaceholders('Olha só 👇\n\n[Ver imagem da Camiseta Zara]')).toBe('Olha só 👇')
    expect(stripImagePlaceholders('Segue: [imagem da camiseta zara] bonita')).toBe('Segue:  bonita')
    expect(stripImagePlaceholders('[foto]')).toBe('')
    expect(stripImagePlaceholders('[Imagens do produto] ok')).toBe('ok')
  })
  it('não mexe em colchetes que não falam de imagem', () => {
    expect(stripImagePlaceholders('Tamanho [2 a 16 anos] disponível')).toBe('Tamanho [2 a 16 anos] disponível')
    expect(stripImagePlaceholders('Veja [fotografia profissional]')).toBe('Veja [fotografia profissional]')
  })
  it('texto sem marcador passa intacto', () => {
    expect(stripImagePlaceholders('Cada camiseta custa R$ 50,00.')).toBe('Cada camiseta custa R$ 50,00.')
  })
})

describe('galleryClosingText', () => {
  it('descarta a lista e fica com a pergunta de quantidade', () => {
    const lista = 'Aqui estão mais opções:\n\n1. **Moletom Marvel**: Confortável.\n2. **Zara**: Estilosa.\n\nVocê pretende levar quantas peças, mais ou menos? Assim, posso te informar sobre os preços!'
    expect(galleryClosingText(lista)).toBe('Você pretende levar quantas peças, mais ou menos?')
  })
  it('sem pergunta na lista, usa a pergunta padrão', () => {
    expect(galleryClosingText('1. **A**: x\n2. **B**: y')).toContain('quantas peças')
  })
  it('texto curto sem lista passa intacto', () => {
    expect(galleryClosingText('Olha só 👇 Pra 12 peças sai R$ 26 cada.')).toBe('Olha só 👇 Pra 12 peças sai R$ 26 cada.')
  })
})
