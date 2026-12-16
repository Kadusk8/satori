import type { NextConfig } from "next";

// Identificador desta build: muda a cada deploy. O valor é fixado no JS durante o build
// (`env` é inlined), então o app aberto sabe de qual deploy ele veio e se atualiza sozinho
// quando sai um novo (ver lib/pwa/app-version.ts). SOURCE_COMMIT vem do Coolify quando
// disponível; senão, o horário do build já basta pra distinguir deploys.
const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID || process.env.SOURCE_COMMIT || `build-${Date.now()}`;

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_BUILD_ID: BUILD_ID,
  },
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

export default nextConfig;
