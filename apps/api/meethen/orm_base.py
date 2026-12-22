from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    """Shared schema for the application and explicitly targeted offline databases."""
