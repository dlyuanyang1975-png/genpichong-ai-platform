FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
COPY bridge ./bridge
ENV HOST=0.0.0.0
ENV PORT=3080
ENV DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 3080
CMD ["node", "src/server.mjs"]
