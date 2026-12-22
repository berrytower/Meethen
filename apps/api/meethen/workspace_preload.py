"""Opt-in loading for a managed dialogue model only."""

import logging
import threading

from .workspace_catalog import model_lease
from .workspace_preferences import preferences


def start_preload(stop: threading.Event) -> None:
    settings = preferences()
    model = settings["llm"]
    if settings.get("preload") and model.startswith("managed:"):

        def preload() -> None:
            try:
                with model_lease(model, "llm", explicit=True, interrupt=stop):
                    pass
            except Exception:
                logging.getLogger(__name__).warning(
                    "Could not preload the selected local dialogue model"
                )

        threading.Thread(target=preload, daemon=True, name="meethen-preload").start()
