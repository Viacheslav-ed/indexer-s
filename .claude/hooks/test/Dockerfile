# The hook tests on bash 3.2, the version macOS ships.
FROM docker.io/library/bash:3.2@sha256:0fd7cb8499c63a3c9345e7088a9cd83bb69f6e895e83833859aff838a0312091

RUN apk add --no-cache git jq

COPY . /hooks

ENTRYPOINT ["bash", "/hooks/test/run.sh"]
