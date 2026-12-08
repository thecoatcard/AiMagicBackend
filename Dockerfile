FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node src/ ./src/
COPY --chown=node:node docs/api/GUIDE.md ./docs/api/GUIDE.md
RUN mkdir -p uploads/payments uploads/tickets \
    && chown -R node:node uploads

USER node

ENV NODE_ENV=production

EXPOSE 3000

CMD ["node", "src/index.js"]
