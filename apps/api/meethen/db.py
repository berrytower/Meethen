from __future__ import annotations

import sqlite3
from collections.abc import Generator

from sqlalchemy import Engine, create_engine, event, inspect, text
from sqlalchemy.orm import Session, sessionmaker

from .config import get_settings
from .table_registry import Base
from .workspace_schema import REVISION, Unsupported, layout
from .workspace_terms import workspace_contains


def _build_engine() -> Engine:
    settings = get_settings()
    connect_args = (
        {"check_same_thread": False} if settings.database_url.startswith("sqlite") else {}
    )
    engine = create_engine(settings.database_url, connect_args=connect_args, pool_pre_ping=True)
    if settings.database_url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def _set_sqlite_pragmas(dbapi_connection: object, _: object) -> None:
            dbapi_connection.create_function(  # type: ignore[attr-defined]
                "meethen_casefold",
                1,
                lambda value: value.casefold() if value else value,
                deterministic=True,
            )
            dbapi_connection.create_function(  # type: ignore[attr-defined]
                "meethen_workspace_contains", 2, workspace_contains, deterministic=True
            )
            cursor = dbapi_connection.cursor()  # type: ignore[attr-defined]
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA busy_timeout=5000")
            cursor.close()

    return engine


engine = _build_engine()
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False, class_=Session)


def begin_write(session: Session) -> None:
    """Reserve the SQLite writer before reading records that are about to change."""
    if session.get_bind().dialect.name == "sqlite":
        session.execute(text("BEGIN IMMEDIATE"))


def create_schema() -> None:
    with engine.begin() as connection:
        if connection.dialect.name == "sqlite":
            # Serialize first startup so app and worker see the same complete layout.
            connection.exec_driver_sql("BEGIN IMMEDIATE")
        inspector = inspect(connection)
        existing = set(inspector.get_table_names())
        if not existing:
            Base.metadata.create_all(connection)
            if get_settings().text_only:
                # Only a new desk needs a first-run choice. Existing stores have no marker.
                connection.execute(
                    Base.metadata.tables["workspace_settings"].insert(),
                    {"name": "initial-script", "value": {"pending": True}},
                )
            return
        if connection.dialect.name == "sqlite":
            raw = connection.connection.driver_connection
            if not isinstance(raw, sqlite3.Connection):
                raise RuntimeError("Expected a SQLite connection.")
            try:
                layout(raw, existing)
            except Unsupported as exc:
                raise RuntimeError(str(exc)) from exc
            return
        expected = Base.metadata.tables
        if "alembic_version" in existing:
            existing.remove("alembic_version")
            versions = connection.exec_driver_sql("SELECT version_num FROM alembic_version")
            if list(versions.scalars()) != [REVISION]:
                raise RuntimeError("Incompatible database schema.")
        if existing != expected.keys() or any(
            {column["name"] for column in inspector.get_columns(name)} != set(table.columns.keys())
            for name, table in expected.items()
        ):
            raise RuntimeError("Incompatible database schema.")


def get_session() -> Generator[Session, None, None]:
    with SessionLocal() as session:
        yield session
