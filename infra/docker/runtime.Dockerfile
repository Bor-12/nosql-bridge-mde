# syntax=docker/dockerfile:1
FROM bridge-orchestrator AS ecs-orchestrator
USER root
RUN apk add --no-cache aws-cli
COPY --chmod=755 infra/docker/start-orchestrator.sh /app/start-orchestrator.sh
COPY infra/docker/bridge.ecs.yaml /app/bridge.ecs.yaml
USER 10001:10001
ENTRYPOINT ["/app/start-orchestrator.sh"]

FROM bridge-worker AS ecs-worker
COPY infra/docker/bridge.ecs.yaml /app/bridge.ecs.yaml
CMD ["--config", "/app/bridge.ecs.yaml"]
