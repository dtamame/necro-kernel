"""Daemon configuration, validated from environment variables with Pydantic v2."""

import json
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Annotated, Final
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

ENV_PREFIX: Final = "NECRO_DAEMON_"
DEFAULT_CORS_ORIGIN: Final = "http://127.0.0.1:5173"
FORBIDDEN_TRACE_ROOTS: Final = (Path("/proc"), Path("/sys"), Path("/dev"))
_INT_RE: Final = re.compile(r"[0-9]{1,12}")


class ConfigError(Exception):
    """Raised when one or more environment variables are invalid."""

    def __init__(self, issues: list[dict[str, str]]) -> None:
        super().__init__("invalid daemon configuration")
        self.issues = issues

    def report(self) -> None:
        """Write one structured JSON error line to standard error."""
        sys.stderr.write(json.dumps({"error": "invalid_config", "issues": self.issues}) + "\n")


def is_valid_origin(origin: str) -> bool:
    """Absolute http or https origin with no path, query, fragment, wildcard, or credentials."""
    if "*" in origin:
        return False
    parts = urlsplit(origin)
    return (
        parts.scheme in ("http", "https")
        and parts.hostname is not None
        and parts.username is None
        and parts.password is None
        and parts.path == ""
        and parts.query == ""
        and parts.fragment == ""
        and origin == f"{parts.scheme}://{parts.netloc}"
    )


class DaemonConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    sampling_interval_ms: Annotated[int, Field(ge=100, le=60_000)] = 1000
    trace_enabled: bool = False
    trace_path: Path = Path("traces/latest.jsonl")
    trace_max_bytes: Annotated[int, Field(ge=1_048_576, le=10 * 1024**3)] = 100 * 1024**2
    cors_origins: tuple[str, ...] = (DEFAULT_CORS_ORIGIN,)

    @field_validator("sampling_interval_ms", "trace_max_bytes", mode="before")
    @classmethod
    def _parse_int(cls, v: object) -> object:
        if isinstance(v, str):
            if _INT_RE.fullmatch(v) is None:
                raise ValueError("expected a decimal integer")
            return int(v)
        return v

    @field_validator("trace_enabled", mode="before")
    @classmethod
    def _parse_bool(cls, v: object) -> object:
        if isinstance(v, str):
            if v not in ("true", "false"):
                raise ValueError("expected 'true' or 'false'")
            return v == "true"
        return v

    @field_validator("trace_path", mode="before")
    @classmethod
    def _check_trace_path(cls, v: object) -> object:
        if isinstance(v, str):
            if v == "" or "\x00" in v:
                raise ValueError("expected a non-empty path")
            resolved = Path(v).resolve()
            if any(resolved.is_relative_to(root) for root in FORBIDDEN_TRACE_ROOTS):
                raise ValueError("trace path must not be under /proc, /sys, or /dev")
            return Path(v)
        return v

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _parse_origins(cls, v: object) -> object:
        if isinstance(v, str):
            origins = tuple(part.strip() for part in v.split(",") if part.strip())
            for origin in origins:
                if not is_valid_origin(origin):
                    raise ValueError(f"invalid origin {origin!r}")
            return origins
        return v

    @classmethod
    def from_environ(cls, env: Mapping[str, str]) -> "DaemonConfig":
        """Validate NECRO_DAEMON_* variables. Unknown variables with the prefix are rejected."""
        field_by_env = {f"{ENV_PREFIX}{name.upper()}": name for name in cls.model_fields}
        unknown = sorted(k for k in env if k.startswith(ENV_PREFIX) and k not in field_by_env)
        if unknown:
            raise ConfigError([{"variable": k, "message": "unknown variable"} for k in unknown])
        values = {field_by_env[k]: env[k] for k in field_by_env if k in env}
        try:
            return cls.model_validate(values)
        except ValidationError as exc:
            issues: list[dict[str, str]] = []
            for error in exc.errors():
                field = str(error["loc"][0]) if error["loc"] else "unknown"
                issues.append({"variable": f"{ENV_PREFIX}{field.upper()}", "message": str(error["msg"])})
            raise ConfigError(issues) from exc
