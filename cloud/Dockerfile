FROM node:22-alpine
WORKDIR /app
COPY relay.mjs ./relay.mjs
ENV PORT=7860
EXPOSE 7860
CMD ["node", "relay.mjs"]
