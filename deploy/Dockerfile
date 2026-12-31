# syntax=docker/dockerfile:1.7
# Two images from one file: --target api and --target worker.
FROM node:22-alpine AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY web web
COPY worker worker
COPY src/main/resources/static src/main/resources/static
RUN npm run build

FROM maven:3.9-eclipse-temurin-21 AS jar
WORKDIR /app
COPY pom.xml .
COPY src/main src/main
COPY --from=web /app/src/main/resources/static src/main/resources/static
RUN --mount=type=cache,target=/root/.m2/repository mvn -B -ntp -Dmaven.test.skip=true package

FROM eclipse-temurin:21-jre-alpine AS api
COPY --from=jar /app/target/relay-*.jar /app/relay.jar
USER 10001:10001
ENTRYPOINT ["java", "-jar", "/app/relay.jar"]

FROM node:20-alpine AS worker
COPY --from=web /app/target/worker.mjs /app/worker.mjs
USER node
ENTRYPOINT ["node", "--max-old-space-size=256", "/app/worker.mjs"]
