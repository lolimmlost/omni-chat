# Omni-Chat: Express + socket.io on :3100. Analytics and canned responses are JSON files in
# /app/data (mount a volume there); chat sessions live in memory.
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p data
ENV PORT=3100
EXPOSE 3100
# instrument.js starts Sentry before the app loads (only when SENTRY_DSN is set; #33).
CMD ["node", "--import", "./server/instrument.js", "server/index.js"]
