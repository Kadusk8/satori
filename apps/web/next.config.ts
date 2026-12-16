import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD } from "next/constants";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Identificador desta build: muda a cada deploy. O valor é fixado no JS durante o build
// (`env` é inlined), então o app aberto sabe de qual deploy ele veio e se atualiza sozinho
// quando sai um novo (ver lib/pwa/app-version.ts).
//
// O build avalia este arquivo mais de uma vez (processo principal + workers de compilação) e o
// servidor avalia de novo ao subir — um `Date.now()` solto dava um ID diferente pro JS do
// navegador e pro servidor (visto em produção: o app achava que sempre havia versão nova). Por
// isso o ID é gerado uma vez só, na primeira avaliação do build, gravado em `.build-id` e
// reaproveitado nas demais (o arquivo vai junto na imagem do deploy).
const BUILD_ID_FILE = join(process.cwd(), ".build-id");
const BUILD_ID_REUSE_MS = 30 * 60 * 1000;

function readBuildIdFile(): string | undefined {
  try {
    return readFileSync(BUILD_ID_FILE, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function resolveBuildId(phase: string): string | undefined {
  if (process.env.NEXT_PUBLIC_BUILD_ID) return process.env.NEXT_PUBLIC_BUILD_ID;
  if (phase === PHASE_PRODUCTION_BUILD) {
    // Arquivo recente = este mesmo build (outra avaliação). Antigo = sobra de build local anterior.
    const fresh = existsSync(BUILD_ID_FILE) && Date.now() - statSync(BUILD_ID_FILE).mtimeMs < BUILD_ID_REUSE_MS;
    const existing = fresh ? readBuildIdFile() : undefined;
    if (existing) return existing;
    const id = process.env.SOURCE_COMMIT || `build-${Date.now()}`;
    writeFileSync(BUILD_ID_FILE, id);
    return id;
  }
  // Servidor em produção (next start) lê o ID gravado no build; em dev fica sem ID (watcher desligado).
  return readBuildIdFile();
}

const nextConfig = (phase: string): NextConfig => {
  const buildId = resolveBuildId(phase);
  return {
    env: buildId ? { NEXT_PUBLIC_BUILD_ID: buildId } : {},
    images: {
      remotePatterns: [
        { protocol: "https", hostname: "res.cloudinary.com" },
      ],
    },
    async headers() {
      return [
        {
          source: "/:path*",
          headers: [
            { key: "X-Content-Type-Options", value: "nosniff" },
            { key: "X-Frame-Options", value: "DENY" },
            { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
            { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
            { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
          ],
        },
        {
          source: "/sw.js",
          headers: [
            { key: "Service-Worker-Allowed", value: "/" },
            { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          ],
        },
      ];
    },
  };
};

export default nextConfig;
