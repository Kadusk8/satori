'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Mic, Send, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'

// Gravação de nota de voz direto no navegador (celular ou computador). O formato gravado
// depende do navegador — iPhone grava mp4/aac, Chrome/Android grava webm/opus — e tanto faz:
// a Evolution Go converte qualquer áudio pra ogg/opus (nota de voz do WhatsApp) antes de enviar.

const MAX_SECONDS = 5 * 60
const MIN_SECONDS = 1

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm']

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return ''
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? ''
}

function extensionFor(mime: string): string {
  if (mime.includes('mp4') || mime.includes('aac')) return 'm4a'
  if (mime.includes('ogg')) return 'ogg'
  return 'webm'
}

function formatDuration(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60)
  const s = totalSeconds % 60
  return `${m}:${s.toString().padStart(2, '0')}`
}

interface VoiceRecorderProps {
  disabled?: boolean
  /** Recebe o arquivo gravado; o envio (upload + WhatsApp) fica com quem chama. */
  onRecorded: (file: File) => Promise<void>
  /** Avisa quando a gravação começa/termina, pra esconder o campo de texto. */
  onRecordingChange?: (recording: boolean) => void
}

export function VoiceRecorder({ disabled, onRecorded, onRecordingChange }: VoiceRecorderProps) {
  const [recording, setRecording] = useState(false)
  const [sending, setSending] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const discardRef = useRef(false)
  const startedAtRef = useRef(0)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const releaseMic = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = null
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }, [])

  const setRecordingState = useCallback(
    (value: boolean) => {
      setRecording(value)
      onRecordingChange?.(value)
    },
    [onRecordingChange]
  )

  // Saiu da tela no meio da gravação: solta o microfone e descarta.
  useEffect(() => {
    return () => {
      discardRef.current = true
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
      releaseMic()
    }
  }, [releaseMic])

  const stop = useCallback((discard: boolean) => {
    discardRef.current = discard
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
  }, [])

  const start = async () => {
    if (recording || sending || disabled) return
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast.error('Este navegador não permite gravar áudio. Atualize o app ou use o Chrome/Safari.')
      return
    }

    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (err) {
      const denied = err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')
      toast.error(denied ? 'Permita o uso do microfone para gravar áudio (nas configurações do navegador/celular).' : 'Não foi possível acessar o microfone.')
      return
    }

    const mimeType = pickMimeType()
    let recorder: MediaRecorder
    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
    } catch {
      stream.getTracks().forEach((t) => t.stop())
      toast.error('Não foi possível iniciar a gravação neste navegador.')
      return
    }

    streamRef.current = stream
    recorderRef.current = recorder
    chunksRef.current = []
    discardRef.current = false

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.onstop = async () => {
      const elapsed = (Date.now() - startedAtRef.current) / 1000
      releaseMic()
      setRecordingState(false)
      if (discardRef.current) return
      if (elapsed < MIN_SECONDS) {
        toast.error('Áudio muito curto')
        return
      }
      const type = recorder.mimeType || mimeType || 'audio/webm'
      const blob = new Blob(chunksRef.current, { type })
      const file = new File([blob], `audio-${Date.now()}.${extensionFor(type)}`, { type })
      setSending(true)
      try {
        await onRecorded(file)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Erro ao enviar áudio')
      } finally {
        setSending(false)
      }
    }

    recorder.start(1000)
    startedAtRef.current = Date.now()
    setSeconds(0)
    setRecordingState(true)
    timerRef.current = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startedAtRef.current) / 1000)
      setSeconds(elapsed)
      if (elapsed >= MAX_SECONDS) stop(false)
    }, 250)
  }

  if (sending) {
    return (
      <Button size="sm" disabled className="h-10 w-10 rounded-xl p-0 shrink-0" title="Enviando áudio">
        <Loader2 className="h-4 w-4 animate-spin" />
      </Button>
    )
  }

  if (!recording) {
    return (
      <Button
        type="button"
        onClick={start}
        disabled={disabled}
        size="sm"
        className="h-10 w-10 rounded-xl p-0 shrink-0"
        title="Gravar áudio"
        aria-label="Gravar áudio"
      >
        <Mic className="h-4 w-4" />
      </Button>
    )
  }

  return (
    <div className="flex flex-1 items-center gap-2">
      <button
        type="button"
        onClick={() => stop(true)}
        className="text-muted-foreground hover:text-destructive transition-colors p-2"
        title="Cancelar gravação"
        aria-label="Cancelar gravação"
      >
        <Trash2 className="h-5 w-5" />
      </button>
      <div className="flex flex-1 items-center gap-2 rounded-xl border bg-muted/50 px-4 h-11 text-sm">
        <span className="h-2.5 w-2.5 rounded-full bg-red-500 animate-pulse" />
        <span className="tabular-nums">{formatDuration(seconds)}</span>
        <span className="text-muted-foreground truncate">Gravando…</span>
      </div>
      <Button
        type="button"
        onClick={() => stop(false)}
        size="sm"
        className="h-10 w-10 rounded-xl p-0 shrink-0"
        title="Enviar áudio"
        aria-label="Enviar áudio"
      >
        <Send className="h-4 w-4" />
      </Button>
    </div>
  )
}
