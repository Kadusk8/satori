// Guardas determinísticas do turno da IA (sem dependências, testáveis sem banco).

/**
 * O fluxo envia UMA foto por resposta, mas a IA às vezes chama send_product_image várias vezes
 * (reenvia o produto anterior, ou foto de itens que só apareceram na busca e o cliente não pediu).
 * Regra: a primeira chamada vale; uma chamada seguinte só substitui se for o produto TOP da busca
 * mais recente do turno (o que o cliente está pedindo agora).
 */
export function shouldReplaceDeferredImage(
  hasDeferredImage: boolean,
  productId: string,
  latestSearchTopProductId: string | null
): boolean {
  if (!hasDeferredImage) return true
  return latestSearchTopProductId !== null && latestSearchTopProductId === productId
}

/**
 * Remove marcadores de imagem escritos como texto — "[imagem da camiseta]", "[Ver imagem da X]",
 * "[foto]" — que o LLM às vezes escreve no lugar de chamar a ferramenta e que chegam quebrados
 * no WhatsApp. Não mexe em colchetes comuns que não falem de imagem/foto.
 */
export function stripImagePlaceholders(text: string): string {
  return text
    .replace(/\[\s*(?:ver\s+)?(?:a\s+)?(?:imagem|imagens|foto|fotos)\b[^\]]*\]/gi, '')
    // Marcador interno da busca ("[tem imagem]" / "🖼️ [tem imagem — use ...]") copiado pro texto
    .replace(/(?:🖼️?\s*)?\[\s*tem imagem[^\]]*\]/gi, '')
    // Promessa de foto que o sistema não cumpre ("Vou te enviar a imagem 👇")
    .replace(/\bvou (?:te )?(?:enviar|mandar|compartilhar) (?:a |uma )?(?:imagem|foto)(?: dele| dela| desse| dessa)?[ \t]*(?:👇|:)?/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const GALERIA_PERGUNTA_PADRAO = 'Você pretende levar quantas peças, mais ou menos? Assim eu te passo os valores 😊'

/**
 * Modo galeria (lojas com preço por perfil): as fotos vão sozinhas, cada uma com a sua legenda, e o
 * texto da IA vira só a pergunta de quantidade. Quando a IA escreveu uma LISTA dos produtos em
 * texto (itens numerados/com marcadores, negrito ou texto longo), descartamos a lista e ficamos
 * com a última pergunta; texto curto e sem lista passa intacto.
 */
export function galleryClosingText(text: string): string {
  const t = text.trim()
  const itens = t.match(/(^|\n)\s*(\d+[.)]|[-•*])\s/g)?.length ?? 0
  const pareceLista = itens >= 2 || /\*\*[^*]+\*\*/.test(t) || t.length > 350 || /\d\.\s+\*\*/.test(t)
  if (!pareceLista) return t
  const perguntas = t.match(/[^.!?\n]{8,}\?/g)
  const ultima = perguntas?.[perguntas.length - 1]?.trim()
  return ultima && !ultima.includes('**') ? ultima : GALERIA_PERGUNTA_PADRAO
}
