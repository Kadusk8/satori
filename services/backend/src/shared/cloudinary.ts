// Upload de áudio do WhatsApp — substitui o bucket `media` do Supabase Storage.
// Cloudinary trata arquivos de áudio como resource_type "video" (não existe
// um tipo "audio" de primeira classe na API clássica de upload).

import { v2 as cloudinary } from 'cloudinary'

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
})

/** Envia os bytes de um áudio pro Cloudinary e retorna a URL pública (https). */
export async function uploadAudio(tenantId: string, messageId: string, bytes: Uint8Array, mimeType: string): Promise<string> {
  const ext = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('mpeg') ? 'mp3' : 'ogg'
  const dataUri = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`

  const result = await cloudinary.uploader.upload(dataUri, {
    resource_type: 'video', // áudio entra sob "video" na API do Cloudinary
    folder: `zapagent/${tenantId}/audio`,
    public_id: messageId,
    format: ext,
    overwrite: true,
  })

  return result.secure_url
}

/** Envia os bytes de uma imagem recebida/enviada no WhatsApp pro Cloudinary e retorna a URL pública (https). */
export async function uploadImage(tenantId: string, messageId: string, bytes: Uint8Array, mimeType: string): Promise<string> {
  const dataUri = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`
  const result = await cloudinary.uploader.upload(dataUri, {
    resource_type: 'image',
    folder: `zapagent/${tenantId}/chat-images`,
    public_id: messageId,
    overwrite: true,
  })
  return result.secure_url
}

const DOCUMENT_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
}

/**
 * Documento (PDF, planilha...) vai como `raw`: o Cloudinary costuma bloquear a entrega de PDF
 * sob `image`, e `raw` serve o arquivo do jeito que veio. Raw não tem `format`, então a extensão
 * vai no public_id (senão o download sai sem extensão).
 */
export async function uploadDocument(tenantId: string, messageId: string, bytes: Uint8Array, mimeType: string): Promise<string> {
  const ext = DOCUMENT_EXT[mimeType] ?? 'bin'
  const dataUri = `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`
  const result = await cloudinary.uploader.upload(dataUri, {
    resource_type: 'raw',
    folder: `zapagent/${tenantId}/chat-docs`,
    public_id: `${messageId}.${ext}`,
    overwrite: true,
  })
  return result.secure_url
}
