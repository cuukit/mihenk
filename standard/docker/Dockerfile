# A local image for the Docker-mode live tests: the base Node image, the two
# public suites' reference participants and the hostile fixtures. It serves
# as the participant image; Dockerfile.judge marks a copy as the judge image.
# Build from the repository root:
#   docker build --pull=false -f standard/docker/Dockerfile -t mihenk-standard-live:test .
FROM node:22-bookworm-slim
COPY standard/example/reference.cjs /opt/mihenk/example.cjs
COPY standard/scenarios/reference.cjs /opt/mihenk/scenarios.cjs
COPY test/fixtures/standard/hostile/ /opt/mihenk/hostile/
