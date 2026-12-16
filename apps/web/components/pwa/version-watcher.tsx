'use client'

import { useEffect } from 'react'
import { toast } from 'sonner'
import { CLIENT_BUILD_ID, alreadyReloadedFor, fetchServerBuildId, isStaleDeploymentError, reloadForNewVersion } from '@/lib/pwa/app-version'

const CHECK_INTERVAL_MS = 5 * 60 * 1000
const MIN_GAP_MS = 30_000

// Tem texto sendo digitado? Nunca recarrega por cima de uma mensagem pela metade.
function isUserTyping(): boolean {
  const el = document.activeElement
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value.trim().length > 0
  return false
}

/**
 * Mantém o app na versão publicada. Componente invisível — renderiza null.
 * - Voltou pro app (saiu do segundo plano / focou a aba) com versão nova no ar → recarrega.
 * - Versão nova detectada com o app em uso → aviso com botão "Atualizar" (não interrompe).
 * - Uma Server Action falhou por versão velha e ninguém tratou → recarrega.
 */
export function VersionWatcher() {
  useEffect(() => {
    if (!CLIENT_BUILD_ID) return

    let lastCheck = 0
    let notified = false
    let pendingReload = false
    let targetBuild: string | undefined

    const check = async (reason: 'return' | 'interval') => {
      if (Date.now() - lastCheck < MIN_GAP_MS) return
      lastCheck = Date.now()
      const serverBuild = await fetchServerBuildId()
      if (!serverBuild || serverBuild === CLIENT_BUILD_ID) return
      if (alreadyReloadedFor(serverBuild)) {
        console.warn(`[version] servidor em ${serverBuild}, app em ${CLIENT_BUILD_ID} mesmo após recarregar — ignorando`)
        return
      }
      targetBuild = serverBuild

      if (reason === 'return' && !isUserTyping()) {
        reloadForNewVersion(serverBuild)
        return
      }
      pendingReload = true
      if (!notified) {
        notified = true
        toast('Nova versão do Satori disponível', {
          duration: Infinity,
          action: { label: 'Atualizar', onClick: () => reloadForNewVersion(targetBuild) },
        })
      }
    }

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      if (pendingReload && !isUserTyping()) {
        reloadForNewVersion(targetBuild)
        return
      }
      void check('return')
    }
    const onFocus = () => void check('return')
    const onRejection = (event: PromiseRejectionEvent) => {
      if (isStaleDeploymentError(event.reason)) reloadForNewVersion()
    }

    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', onFocus)
    window.addEventListener('unhandledrejection', onRejection)
    const timer = setInterval(() => void check('interval'), CHECK_INTERVAL_MS)

    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('unhandledrejection', onRejection)
      clearInterval(timer)
    }
  }, [])

  return null
}
