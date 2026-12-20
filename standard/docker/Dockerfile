# A local image for the Docker-mode live tests: the base Node image and the
# calibration suite's reference participant. Build from the standard/ folder:
#   docker build --pull=false -f standard/docker/Dockerfile -t mihenk-standard-live:test standard
FROM node:22-bookworm-slim
COPY example/reference.cjs /opt/mihenk/reference.cjs
