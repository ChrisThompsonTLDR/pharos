FROM python:3.15-slim@sha256:65a65fc7b30b06cb6df4930fd4650697cb23f4c2698ab81fc87e4b031bc36928
ARG DBOS_VERSION
COPY locks/${DBOS_VERSION}.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt
WORKDIR /app
COPY app.py ./
ENTRYPOINT ["python", "/app/app.py"]
