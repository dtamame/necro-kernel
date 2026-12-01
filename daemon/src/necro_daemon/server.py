"""FastAPI application: SSE `/events`, JSON `/snapshot`, and optional JSONL trace recording.

The Collector thread hands items to the event loop with `call_soon_threadsafe`.
Sequence numbers, the ring buffer, client queues, and the trace file are all
touched only from the loop thread, so they need no locks.
"""

import asyncio
import json
import logging
import os
import re
import threading
import time
import uuid
from collections import deque
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import BinaryIO, Final

import uvicorn
from fastapi import FastAPI, Request
from sse_starlette.sse import EventSourceResponse
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from .collectors import (
    Collector,
    Emission,
    SinkItem,
    SourceOk,
    resolve_journal_executable,
)
from .config import ConfigError, DaemonConfig
from .models import (
    ENVELOPE_BY_KIND,
    HEALTH_SOURCES,
    SCHEMA_VERSION,
    UUID_PATTERN,
    GpuMetricsEnvelope,
    GpuProcessesEnvelope,
    Health,
    KernelLogEnvelope,
    LatestEvents,
    MemoryEnvelope,
    PcieLinkEnvelope,
    ProcessesEnvelope,
    SessionStartEnvelope,
    SessionStartPayload,
    Snapshot,
    SourceHealth,
    SystemLoadEnvelope,
    WarningEnvelope,
    WarningPayload,
    encode_event,
    utc_timestamp,
)
from .parsers import warning

RING_SIZE: Final = 1024
CLIENT_QUEUE_SIZE: Final = 256
WARNING_INTERVAL_S: Final = 60.0
SSE_PING_S: Final = 15
DEFAULT_TRACE_MAX_BYTES: Final = 100 * 1024**2
ALLOWED_HOSTS: Final = frozenset({"127.0.0.1:8765", "localhost:8765"})
EVENT_PATHS: Final = frozenset({"/events", "/snapshot"})
_SEQ_RE: Final = re.compile(r"[0-9]{1,16}")
_UUID_RE: Final = re.compile(UUID_PATTERN)

_log = logging.getLogger("necro_daemon.server")


@dataclass(frozen=True, slots=True)
class HubEntry:
    sequence: int
    kind: str
    line: str


class ClientQueue:
    """Bounded per-client queue. When full it drops the oldest entry and counts the drop."""

    def __init__(self, maxsize: int) -> None:
        self._maxsize = maxsize
        self._items: deque[HubEntry] = deque()
        self._ready = asyncio.Event()
        self.dropped = 0

    def push(self, entry: HubEntry) -> None:
        if len(self._items) >= self._maxsize:
            self._items.popleft()
            self.dropped += 1
        self._items.append(entry)
        self._ready.set()

    async def next(self) -> HubEntry:
        while not self._items:
            self._ready.clear()
            await self._ready.wait()
        return self._items.popleft()


class Hub:
    """Event_Ring_Buffer (last 1024 session events) plus the set of live client queues."""

    def __init__(self, *, ring_size: int = RING_SIZE, client_queue_size: int = CLIENT_QUEUE_SIZE) -> None:
        self._ring: deque[HubEntry] = deque(maxlen=ring_size)
        self._clients: set[ClientQueue] = set()
        self._client_queue_size = client_queue_size

    def publish(self, entry: HubEntry) -> None:
        self._ring.append(entry)
        for client in self._clients:
            client.push(entry)

    def register(self) -> ClientQueue:
        queue = ClientQueue(self._client_queue_size)
        self._clients.add(queue)
        return queue

    def unregister(self, queue: ClientQueue) -> None:
        self._clients.discard(queue)

    def replay_after(self, sequence: int) -> list[HubEntry] | None:
        """Entries after `sequence`, or None when some of them have already left the ring."""
        if self._ring and sequence + 1 < self._ring[0].sequence:
            return None
        return [entry for entry in self._ring if entry.sequence > sequence]


class WarningLimiter:
    """At most one warning per (source, source_path, error_kind) per 60 s. `mark_ok` resets a source."""

    def __init__(self, monotonic: Callable[[], float]) -> None:
        self._monotonic = monotonic
        self._last: dict[tuple[str, str, str], float] = {}

    def allow(self, key: tuple[str, str, str]) -> bool:
        now = self._monotonic()
        last = self._last.get(key)
        if last is not None and now - last < WARNING_INTERVAL_S:
            return False
        self._last[key] = now
        return True

    def mark_ok(self, source: str) -> None:
        for key in [k for k in self._last if k[0] == source]:
            del self._last[key]


def _previous_session_id(path: Path) -> str | None:
    """Read the session id from the first line of an existing trace, if it has one."""
    try:
        with path.open("rb") as handle:
            first = handle.readline(4096)
        obj = json.loads(first)
    except (OSError, ValueError, RecursionError):
        return None
    if not isinstance(obj, dict):
        return None
    sid = obj.get("session_id")
    return sid if isinstance(sid, str) and _UUID_RE.fullmatch(sid) else None


def _rotate_existing(path: Path) -> None:
    """Rename an existing trace to <stem>.<previous session id>.jsonl, adding -1, -2 on collision."""
    tag = _previous_session_id(path) or f"orphan-{path.stat().st_mtime_ns}"
    target = path.with_name(f"{path.stem}.{tag}{path.suffix}")
    counter = 1
    while target.exists():
        target = path.with_name(f"{path.stem}.{tag}-{counter}{path.suffix}")
        counter += 1
    path.rename(target)


class TraceWriter:
    """Appends encoded envelopes to one JSONL file. Stops for the rest of the session on limit or error."""

    def __init__(self, handle: BinaryIO, path: Path, max_bytes: int) -> None:
        self._handle: BinaryIO | None = handle
        self._path = path
        self._max_bytes = max_bytes
        self._written = 0

    @classmethod
    def open(cls, path: Path, *, max_bytes: int, session_start_line: str) -> "TraceWriter | WarningPayload":
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.exists():
                _rotate_existing(path)
            handle = path.open("xb")
        except OSError as exc:
            return warning("trace_writer", str(path), "os_error", f"cannot open trace file: {exc.strerror}")
        writer = cls(handle, path, max_bytes)
        problem = writer.write(session_start_line)
        if problem is not None:
            writer.close()
            return problem
        return writer

    def write(self, line: str) -> WarningPayload | None:
        """Write one line and flush it. Returns a warning when recording stops, else None."""
        if self._handle is None:
            return None
        data = line.encode("utf-8") + b"\n"
        if self._written + len(data) > self._max_bytes:
            self.close()
            return warning("trace_writer", str(self._path), "trace_limit", "trace size limit reached; recording stopped")
        try:
            self._handle.write(data)
            self._handle.flush()
        except OSError as exc:
            self._drop_handle()
            return warning("trace_writer", str(self._path), "os_error", f"trace write failed: {exc.strerror}")
        self._written += len(data)
        return None

    def _drop_handle(self) -> None:
        if self._handle is not None:
            try:
                self._handle.close()
            except OSError as exc:
                _log.warning("closing trace file failed: %r", exc)
            self._handle = None

    def close(self) -> WarningPayload | None:
        """Flush, fsync, and close. Returns a warning when the final sync fails."""
        if self._handle is None:
            return None
        try:
            self._handle.flush()
            os.fsync(self._handle.fileno())
        except OSError as exc:
            self._drop_handle()
            return warning("trace_writer", str(self._path), "os_error", f"final fsync failed: {exc.strerror}")
        self._drop_handle()
        return None


class Emitter:
    """Assigns sequence numbers, validates envelopes, rate-limits warnings, and fans out results."""

    def __init__(
        self,
        *,
        session_id: str,
        hub: Hub,
        monotonic: Callable[[], float] = time.monotonic,
        trace_path: Path | None = None,
        trace_max_bytes: int = DEFAULT_TRACE_MAX_BYTES,
    ) -> None:
        self.session_id = session_id
        self.hub = hub
        self._limiter = WarningLimiter(monotonic)
        self._trace_path = trace_path
        self._trace_max_bytes = trace_max_bytes
        self._writer: TraceWriter | None = None
        self._session_start: SessionStartEnvelope | None = None
        self._session_line = ""
        self._seq = 0
        self._last_timestamp = ""
        self._system_load: SystemLoadEnvelope | None = None
        self._memory: MemoryEnvelope | None = None
        self._kernel_log: KernelLogEnvelope | None = None
        self._processes: ProcessesEnvelope | None = None
        self._pcie: dict[str, PcieLinkEnvelope] = {}
        self._gpu: dict[int, GpuMetricsEnvelope] = {}
        self._gpu_procs: dict[int, GpuProcessesEnvelope] = {}
        self._unavailable: set[str] = set()
        self._last_warning: dict[str, WarningEnvelope] = {}

    @property
    def started(self) -> bool:
        return self._session_start is not None

    @property
    def session_start_line(self) -> str:
        return self._session_line

    @property
    def last_timestamp(self) -> str:
        return self._last_timestamp

    def _envelope(self, kind: str, payload: object, sequence: int, timestamp: str):  # type: ignore[no-untyped-def]
        cls = ENVELOPE_BY_KIND[kind]
        return cls(
            schema_version=SCHEMA_VERSION,
            session_id=self.session_id,
            source="daemon",
            sequence=sequence,
            timestamp=timestamp,
            kind=kind,
            payload=payload,
        )

    def start_session(self, payload: SessionStartPayload, timestamp: str) -> SessionStartEnvelope:
        """Create the sequence 0 Session_Start_Event and open the trace file, if one is configured."""
        if self._session_start is not None:
            raise RuntimeError("session already started")
        env = SessionStartEnvelope(
            schema_version=SCHEMA_VERSION,
            session_id=self.session_id,
            source="daemon",
            sequence=0,
            timestamp=timestamp,
            kind="session_start",
            payload=payload,
        )
        self._session_start = env
        self._session_line = encode_event(env)
        self._seq = 0
        self._last_timestamp = timestamp
        if self._trace_path is not None:
            opened = TraceWriter.open(
                self._trace_path, max_bytes=self._trace_max_bytes, session_start_line=self._session_line
            )
            if isinstance(opened, WarningPayload):
                self.submit(Emission(payload=opened, timestamp=timestamp))
            else:
                self._writer = opened
        return env

    def submit(self, item: SinkItem) -> None:
        """Handle one item from the Collector. Must run on the event loop thread."""
        if self._session_start is None:
            raise RuntimeError("submit called before start_session")
        if isinstance(item, SourceOk):
            self._limiter.mark_ok(item.source)
            self._unavailable.discard(item.source)
            return
        payload = item.payload
        timestamp = item.timestamp
        self._last_timestamp = timestamp
        if isinstance(payload, WarningPayload):
            if payload.source in HEALTH_SOURCES:
                self._unavailable.add(payload.source)
            if not self._limiter.allow((payload.source, payload.source_path, payload.error_kind)):
                return
            self._seq += 1
            env = self._envelope("warning", payload, self._seq, timestamp)
            if payload.source in HEALTH_SOURCES:
                self._last_warning[payload.source] = env
            self._publish("warning", env)
            return
        kind = _kind_of(payload)
        self._seq += 1
        env = self._envelope(kind, payload, self._seq, timestamp)
        self._record(env)
        self._publish(kind, env)

    def _publish(self, kind: str, env: object) -> None:
        line = encode_event(env)  # type: ignore[arg-type]
        self.hub.publish(HubEntry(sequence=self._seq, kind=kind, line=line))
        if self._writer is not None:
            problem = self._writer.write(line)
            if problem is not None:
                self.submit(Emission(payload=problem, timestamp=self._last_timestamp))

    def _record(self, env: object) -> None:
        if isinstance(env, SystemLoadEnvelope):
            self._system_load = env
        elif isinstance(env, MemoryEnvelope):
            self._memory = env
        elif isinstance(env, KernelLogEnvelope):
            self._kernel_log = env
        elif isinstance(env, ProcessesEnvelope):
            self._processes = env
        elif isinstance(env, PcieLinkEnvelope):
            self._pcie[env.payload.card] = env
        elif isinstance(env, GpuMetricsEnvelope):
            self._gpu[env.payload.gpu_index] = env
        elif isinstance(env, GpuProcessesEnvelope):
            self._gpu_procs[env.payload.gpu_index] = env

    def client_notice(self, message: str, *, sequence: int) -> str:
        """Encode a client-scoped backpressure notice. It is never buffered or written to a trace."""
        payload = WarningPayload(
            source="sse",
            source_path="/events",
            error_kind="backpressure",
            message=message,
            scope="client",
        )
        return encode_event(self._envelope("warning", payload, sequence, self._last_timestamp))

    def snapshot(self) -> Snapshot:
        if self._session_start is None:
            raise RuntimeError("snapshot requested before start_session")
        sources = tuple(
            SourceHealth(
                source=name,  # type: ignore[arg-type]
                status="unavailable" if name in self._unavailable else "ok",
                last_warning=self._last_warning.get(name),
            )
            for name in HEALTH_SOURCES
        )
        status = "degraded" if self._unavailable else "ok"
        latest = LatestEvents(
            system_load=self._system_load,
            memory=self._memory,
            pcie_link=tuple(self._pcie[card] for card in sorted(self._pcie)),
            gpu_metrics=tuple(self._gpu[index] for index in sorted(self._gpu)),
            gpu_processes=tuple(self._gpu_procs[index] for index in sorted(self._gpu_procs)),
            processes=self._processes,
            kernel_log=self._kernel_log,
        )
        return Snapshot(
            schema_version=SCHEMA_VERSION,
            session_id=self.session_id,
            latest_sequence=self._seq,
            session_start=self._session_start,
            latest=latest,
            health=Health(status=status, sources=sources),  # type: ignore[arg-type]
        )

    def close(self) -> WarningPayload | None:
        if self._writer is None:
            return None
        problem = self._writer.close()
        self._writer = None
        return problem


def _kind_of(payload: object) -> str:
    from .models import (
        GpuMetricsPayload,
        GpuProcessesPayload,
        KernelLogPayload,
        MemoryPayload,
        PcieLinkPayload,
        ProcessesPayload,
        SystemLoadPayload,
    )

    mapping: list[tuple[type, str]] = [
        (SystemLoadPayload, "system_load"),
        (MemoryPayload, "memory"),
        (PcieLinkPayload, "pcie_link"),
        (GpuMetricsPayload, "gpu_metrics"),
        (GpuProcessesPayload, "gpu_processes"),
        (KernelLogPayload, "kernel_log"),
        (ProcessesPayload, "processes"),
    ]
    for cls, kind in mapping:
        if isinstance(payload, cls):
            return kind
    raise TypeError(f"no event kind for payload {type(payload).__name__}")


class HttpGuard:
    """Outermost ASGI middleware. Checks Host, rejects non-GET on event paths, and adds CORS headers."""

    def __init__(self, app: ASGIApp, *, allowed_hosts: frozenset[str], cors_origins: frozenset[str]) -> None:
        self._app = app
        self._hosts = allowed_hosts
        self._origins = cors_origins

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope["headers"]}
        method = str(scope["method"])
        path = str(scope["path"])
        if headers.get("host") not in self._hosts:
            await JSONResponse({"error": "forbidden_host"}, status_code=403)(scope, receive, send)
            return
        if path in EVENT_PATHS and method != "GET":
            await JSONResponse(
                {"error": "method_not_allowed"}, status_code=405, headers={"Allow": "GET"}
            )(scope, receive, send)
            return
        origin = headers.get("origin")
        if method != "GET" or origin is None or origin not in self._origins:
            await self._app(scope, receive, send)
            return

        async def send_with_cors(message: Message) -> None:
            if message["type"] == "http.response.start":
                extra = [
                    (b"access-control-allow-origin", origin.encode("latin-1")),
                    (b"vary", b"Origin"),
                ]
                message = {**message, "headers": [*message.get("headers", []), *extra]}
            await send(message)

        await self._app(scope, receive, send_with_cors)


async def _event_stream(emitter: Emitter, last_event_id: str | None) -> AsyncIterator[dict[str, str]]:
    """One SSE connection: session start, then replay (if requested), then live events."""
    queue = emitter.hub.register()
    last_seq = 0
    try:
        yield {"id": "0", "event": "session_start", "data": emitter.session_start_line}
        if last_event_id is not None:
            if _SEQ_RE.fullmatch(last_event_id) is None:
                yield {
                    "event": "warning",
                    "data": emitter.client_notice("Last-Event-ID is not a valid sequence number", sequence=last_seq),
                }
            else:
                replay = emitter.hub.replay_after(int(last_event_id))
                if replay is None:
                    yield {
                        "event": "warning",
                        "data": emitter.client_notice(
                            "Last-Event-ID is older than the buffered events", sequence=last_seq
                        ),
                    }
                else:
                    for entry in replay:
                        yield {"id": str(entry.sequence), "event": entry.kind, "data": entry.line}
                        last_seq = entry.sequence
        while True:
            if queue.dropped:
                dropped = queue.dropped
                queue.dropped = 0
                yield {
                    "event": "warning",
                    "data": emitter.client_notice(f"{dropped} event(s) dropped for this client", sequence=last_seq),
                }
            entry = await queue.next()
            yield {"id": str(entry.sequence), "event": entry.kind, "data": entry.line}
            last_seq = entry.sequence
    finally:
        emitter.hub.unregister(queue)


def create_app(
    config: DaemonConfig,
    *,
    emitter: Emitter,
    start_collector: bool = False,
) -> ASGIApp:
    """Build the HTTP application. With start_collector, the lifespan starts the Collector thread."""
    stop = threading.Event()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        thread: threading.Thread | None = None
        if start_collector:
            loop = asyncio.get_running_loop()
            cpu_count = max(1, min(4096, os.cpu_count() or 1))
            emitter.start_session(
                SessionStartPayload(
                    daemon_version=_daemon_version(),
                    sampling_interval_ms=config.sampling_interval_ms,
                    daemon_pid=os.getpid(),
                    cpu_count=cpu_count,
                    provenance="recorded",
                ),
                utc_timestamp(datetime.now(UTC)),
            )

            def sink(item: SinkItem) -> None:
                loop.call_soon_threadsafe(emitter.submit, item)

            collector = Collector(
                sink=sink,
                interval_s=config.sampling_interval_ms / 1000.0,
                cpu_count=cpu_count,
                journal_executable=resolve_journal_executable(),
            )
            thread = threading.Thread(
                target=collector.run_forever, args=(stop,), name="necro-collector", daemon=True
            )
            thread.start()
        try:
            yield
        finally:
            stop.set()
            if thread is not None:
                await asyncio.to_thread(thread.join, 5.0)
            problem = emitter.close()
            if problem is not None:
                _log.warning("trace finalization: %s", problem.message)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)

    @app.get("/snapshot")
    async def snapshot() -> Response:
        if not emitter.started:
            return JSONResponse({"error": "not_started"}, status_code=503)
        return Response(content=emitter.snapshot().model_dump_json(), media_type="application/json")

    @app.get("/events")
    async def events(request: Request) -> EventSourceResponse:
        return EventSourceResponse(
            _event_stream(emitter, request.headers.get("last-event-id")),
            ping=SSE_PING_S,
        )

    return HttpGuard(
        app,
        allowed_hosts=ALLOWED_HOSTS,
        cors_origins=frozenset(config.cors_origins),
    )


def _daemon_version() -> str:
    from . import __version__

    return __version__


def main() -> None:
    """Entry point. Validates configuration before binding 127.0.0.1:8765."""
    try:
        config = DaemonConfig.from_environ(os.environ)
    except ConfigError as exc:
        exc.report()
        raise SystemExit(2) from exc
    emitter = Emitter(
        session_id=str(uuid.uuid4()),
        hub=Hub(),
        trace_path=config.trace_path if config.trace_enabled else None,
        trace_max_bytes=config.trace_max_bytes,
    )
    app = create_app(config, emitter=emitter, start_collector=True)
    uvicorn.run(app, host="127.0.0.1", port=8765, log_level="warning", lifespan="on")


__all__ = ["Emitter", "HttpGuard", "Hub", "TraceWriter", "create_app", "main"]
