FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash libarchive13 poppler-utils python3 python3-pil \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node plugins ./plugins
COPY --chown=node:node skills ./skills
COPY --chown=node:node web ./web
COPY --chown=node:node run.sh ./
RUN sed -i 's/\r$//' run.sh
USER node
ENTRYPOINT ["bash", "/app/run.sh"]
CMD ["--help"]
