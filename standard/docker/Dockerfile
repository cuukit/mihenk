# A local image for the Docker-mode live tests: the base Node image and the
# two public suites' reference participants. It serves as the participant
# image and, separately tagged or not, as the judge image (node on PATH).
# Build from the standard/ folder:
#   docker build --pull=false -f standard/docker/Dockerfile -t mihenk-standard-live:test standard
FROM node:22-bookworm-slim
COPY example/reference.cjs /opt/mihenk/example.cjs
COPY scenarios/reference.cjs /opt/mihenk/scenarios.cjs
