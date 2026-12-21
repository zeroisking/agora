FROM node:22
# node:22 完整版自带 openssl CLI（slim 没有，apt 源在国内/受限网络常拉不动）。

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4310 \
    AGORA_DATA_DIR=/app/data \
    AGORA_BASE_URL=http://localhost:4310 \
    AGORA_ACCESS_LOG=true

COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# 代码文件交给运行用户：工作区里 600 权限的文件在镜像里也要读得到。
COPY --chown=node:node . .

# 数据目录必须属于运行用户；命名卷首次创建时会继承镜像里的属主。
# 备份目录同理：容器内 cron/手动跑 scripts/backup.sh 要能写 /app/backups。
RUN mkdir -p /app/data /app/data/uploads /app/backups && chown -R node:node /app/data /app/backups

USER node

EXPOSE 4310
VOLUME ["/app/data", "/app/backups"]

# 用 /readyz 而不是 /healthz：数据目录不可写时不应继续接流量。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PORT||4310;fetch('http://127.0.0.1:'+p+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
