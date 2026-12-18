FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV NEXT_OUTPUT_STANDALONE=true
ENV LOGPULSE_STORAGE_MODE=local
RUN npm run build:monitor && npm run build

# Install only Node's runtime libraries and trusted roots. Keep apk metadata for scanners.
FROM node:22-alpine AS runtime-files
RUN mkdir -p /runtime/etc/apk /runtime/usr/local/bin /runtime/app/.logpulse-data /runtime/tmp \
    && cp -r /etc/apk/keys /etc/apk/repositories /runtime/etc/apk/ \
    && apk --root /runtime --initdb --no-cache --no-scripts add libstdc++ ca-certificates-bundle \
    && cp -L /etc/os-release /etc/alpine-release /runtime/etc/ \
    && cp /usr/local/bin/node /runtime/usr/local/bin/ \
    && chmod 1777 /runtime/tmp && chown 1001:1001 /runtime/app/.logpulse-data \
    && test ! -e /runtime/bin/busybox

FROM scratch AS runner
COPY --from=runtime-files /runtime/ /
WORKDIR /app
ENV PATH=/usr/local/bin NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=builder /app/build/monitor.cjs ./build/monitor.cjs
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/data ./data
COPY --from=builder /app/scripts ./scripts

USER 1001:1001
RUN ["node", "-e", "require('pg'); require('next')"]
EXPOSE 3000
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
