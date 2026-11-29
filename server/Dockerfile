FROM node:24-slim

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src

ENV NODE_ENV=production
ENV PORT=8787
ENV DB_PATH=/app/data/relaydesk.sqlite

EXPOSE 8787
CMD ["node", "src/index.js"]
