FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY server.ts ./
COPY public ./public
USER bun
EXPOSE 8090
CMD ["bun", "server.ts"]
