"""Single metadata entry point for runtime schema creation, fixtures and Alembic.

Register new table modules here. They must not import HTTP routes or create an engine.
"""

from . import assistant_tables, models, people_tables, processing_tables, record_links  # noqa: F401
from .orm_base import Base as Base
