# AI Career Advisor — FastAPI Backend Container (Zero-Cost Render Free / Staging)
# Build from repository root:
#   docker build -f backend/Dockerfile -t ai-career-advisor-backend:staging .

FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=5000

WORKDIR /app

# Create a dedicated non-root user and group for runtime execution.
RUN groupadd --system --gid 10001 appuser \
    && useradd --system --uid 10001 --gid appuser --no-create-home --shell /usr/sbin/nologin appuser

# Install backend dependencies first for Docker layer caching.
COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt

# Copy Alembic config and backend application code (respects root .dockerignore).
COPY alembic.ini /app/alembic.ini
COPY backend /app/backend

# Create writable ephemeral upload/runtime directories owned by appuser.
RUN mkdir -p /app/uploads/private /app/uploads/analysis /app/uploads/jdxr \
             /app/backend/uploads/private /app/backend/uploads/analysis /app/backend/uploads/jdxr \
    && chown -R appuser:appuser /app/uploads /app/backend/uploads

WORKDIR /app/backend
USER appuser

EXPOSE 5000

# Container liveness probe (uses Python stdlib; no curl required).
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import os, urllib.request; port = os.environ.get('PORT', '5000'); urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=3).read()"

# Do NOT auto-run Alembic migrations on container start; keep migrations explicit.
# Use exec so uvicorn receives SIGTERM directly as PID 1 and honors Render's $PORT.
CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port ${PORT:-5000}"]
