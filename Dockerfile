FROM node:22-alpine
# wget já vem no alpine (usado no healthcheck)
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY . .
ENV PORTA=8090
EXPOSE 8090
USER node
CMD ["node", "servidor.js"]
