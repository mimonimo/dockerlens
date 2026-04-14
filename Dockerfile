FROM python:3.12-slim

WORKDIR /app
COPY pyproject.toml README.md LICENSE ./
COPY dockerlens/ dockerlens/

RUN pip install --no-cache-dir .

EXPOSE 7420

ENTRYPOINT ["dockerlens"]
CMD ["--host", "0.0.0.0", "--port", "7420"]
