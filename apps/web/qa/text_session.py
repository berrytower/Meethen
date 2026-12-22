"""Run the ordinary text launcher with a shutdown signal owned by this QA process."""

import argparse
import os
import threading
from unittest.mock import patch

import uvicorn
from meethen.text_workspace import main
from qa_ports import disposable_port

_run = uvicorn.Server.run


def serve(server: uvicorn.Server, *args, **kwargs) -> None:
    def stop_on_eof() -> None:
        # The only writer is the parent test. An interrupted test also closes its pipe.
        os.read(0, 1)
        server.should_exit = True

    threading.Thread(target=stop_on_eof, daemon=True).start()
    _run(server, *args, **kwargs)


if __name__ == "__main__":
    # Validate the QA-only port before the regular launcher can open its store.
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--port", type=disposable_port, required=True)
    parser.parse_known_args()
    with patch.object(uvicorn.Server, "run", serve):
        main()
