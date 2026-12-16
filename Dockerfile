FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY client/package.json client/package-lock.json* ./client/
RUN npm --prefix client ci

COPY . .
RUN npm run build && rm -rf client/node_modules

ENV NODE_ENV=production
ENV PORT=4000
EXPOSE 4000

CMD ["node", "server/src/index.js"]
