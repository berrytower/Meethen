"""Ports reserved for persistent services, shared with the browser checks."""

import argparse
import json
from pathlib import Path

RESERVED_PORTS = frozenset(
    json.loads(Path(__file__).with_name("reserved-ports.json").read_text(encoding="utf-8"))
)


def disposable_port(value: str) -> int:
    port = int(value)
    if port in RESERVED_PORTS:
        raise argparse.ArgumentTypeError(f"Port {port} is reserved. Use a disposable test server.")
    return port


def workspace_port(value: str) -> int:
    port = disposable_port(value)
    if not 8400 <= port < 8500:
        raise argparse.ArgumentTypeError("Use a free 84xx test port.")
    return port
