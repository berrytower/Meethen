"""Read-only workspace layout checks shared by startup and standalone backups."""

import sqlite3

from .local_storage import StorageError

REVISION = "20261218_0004"
type Schema = dict[str, list[tuple[str, str, int]]]

# A partially applied migration can leave a readable SQLite file without
# enough information to recover the work, including on an unversioned install.
# Frozen at REVISION, validated against every table at test time. Keep this module
# independent of the ORM so an interrupted upgrade cannot trigger an app startup.
REQUIRED = {
    "meeting_processing": ("meeting_id status options job review items", "meeting_id"),
    "people": ("id name aliases remember revision", "id"),
    "person_speakers": ("speaker_id person_id", "speaker_id"),
    "speaker_changes": ("id meeting_id before speaker_id created_at", "id"),
    "voice_samples": (
        "id person_id meeting_id segment_id start_ms end_ms model preprocessing dimension features",
        "id",
    ),
    "assistant_turns": ("id meeting_id created_at question answer reset activities sources", "id"),
    "meeting_knowledge": ("meeting_id revision terms stale dismissed", "meeting_id"),
    "private_reminders": ("id meeting_id text due_at state revision", "id"),
    "meeting_minutes": (
        "content created_at edited first last meeting_id model prompt_digest prompt_version request_digest revision source_digest total",
        "meeting_id revision",
    ),
    "action_items": (
        "assignee case_id created_at due_date evidence_segment_ids id meeting_id review_status task updated_at workflow_status",
        "id",
    ),
    "caption_records": (
        "attribution digest filename meeting_date meeting_id original source_url",
        "meeting_id",
    ),
    "case_folders": ("id return_note title updated_at version", "id"),
    "case_meetings": ("case_id meeting_id position", "case_id meeting_id"),
    "decisions": (
        "created_at evidence_segment_ids id lifecycle_status meeting_id rationale review_status statement supersedes_decision_id updated_at",
        "id",
    ),
    "entity_revisions": ("action after before created_at entity_id entity_type id", "id"),
    "keywords": (
        "evidence_segment_ids id label meeting_id normalized_label review_status source",
        "id",
    ),
    "listening_chapters": ("meeting_id note revision start_ms title", "meeting_id start_ms"),
    "meeting_sections": ("end_ms id meeting_id presenter start_ms title", "id"),
    "meetings": (
        "analysis_model analysis_provider created_at duration_ms error_code error_message glossary id language media_deleted_at media_filename media_path media_sha256 open_questions speaker_mode status summary teams_path title updated_at",
        "id",
    ),
    "pending_meeting_cleanup": ("meeting_id", "meeting_id"),
    "workspace_settings": ("name value", "name"),
    "pipeline_jobs": (
        "analysis_consent_sha256 attempts config_hash created_at error_message finished_at id meeting_id progress speech_config stage started_at status subscription_client",
        "id",
    ),
    "speakers": ("display_name id label meeting_id source", "id"),
    "transcript_segments": (
        "avg_logprob end_ms evidence id meeting_id overlap sequence speaker_id start_ms text",
        "id",
    ),
    "written_attribution_revisions": (
        "attribution credit_hash meeting_id version",
        "meeting_id version",
    ),
    "written_records": (
        "attribution digest imported_at kind meeting_date meeting_id source_url",
        "meeting_id",
    ),
    "written_revisions": ("child_id linked_at parent_id", "child_id"),
    "alembic_version": ("version_num", "version_num"),
}


# Each foreign key in this revision is single-column. The row-level
# foreign_key_check cannot detect a missing relationship or a changed action.
FOREIGN_KEYS = {
    (table, "meeting_id", "meetings", "id", "CASCADE")
    for table in (
        "meeting_processing",
        "speaker_changes",
        "voice_samples",
        "assistant_turns",
        "meeting_knowledge",
        "caption_records",
        "case_meetings",
        "keywords",
        "listening_chapters",
        "meeting_minutes",
        "meeting_sections",
        "pipeline_jobs",
        "speakers",
        "transcript_segments",
        "written_records",
    )
} | {
    ("person_speakers", "speaker_id", "speakers", "id", "CASCADE"),
    ("person_speakers", "person_id", "people", "id", "NO ACTION"),
    ("speaker_changes", "speaker_id", "speakers", "id", "CASCADE"),
    ("voice_samples", "person_id", "people", "id", "NO ACTION"),
    ("voice_samples", "segment_id", "transcript_segments", "id", "CASCADE"),
    ("private_reminders", "meeting_id", "meetings", "id", "SET NULL"),
    ("action_items", "meeting_id", "meetings", "id", "SET NULL"),
    ("decisions", "meeting_id", "meetings", "id", "SET NULL"),
    ("decisions", "supersedes_decision_id", "decisions", "id", "NO ACTION"),
    ("case_meetings", "case_id", "case_folders", "id", "CASCADE"),
    ("transcript_segments", "speaker_id", "speakers", "id", "SET NULL"),
    ("written_attribution_revisions", "meeting_id", "written_records", "meeting_id", "CASCADE"),
    ("written_revisions", "child_id", "written_records", "meeting_id", "CASCADE"),
    ("written_revisions", "parent_id", "written_records", "meeting_id", "SET NULL"),
}


class Unsupported(StorageError):
    def __init__(self) -> None:
        super().__init__(
            "Incompatible database schema. Use an empty workspace or a compatible backup."
        )


def layout(db: sqlite3.Connection, tables: set[str]) -> Schema:
    """Check known names before using them in SQL. Never migrate or scan meeting data."""
    tables = {name for name in tables if not name.startswith("sqlite_")}
    if tables - {"alembic_version"} != REQUIRED.keys() - {"alembic_version"}:
        raise Unsupported
    result: Schema = {}
    missing_keys = FOREIGN_KEYS.copy()
    for table in sorted(tables):
        required, primary = REQUIRED[table]
        columns = []
        required_values = set()
        for _, name, kind, not_null, _, pk, hidden in db.execute(f'PRAGMA table_xinfo("{table}")'):
            if hidden:
                raise Unsupported
            if not_null:
                required_values.add(name)
            columns.append((name, kind, pk))
        for _, seq, target, source, dest, update, action, _ in db.execute(
            f'PRAGMA foreign_key_list("{table}")'
        ):
            key = table, source, target, dest, action
            if seq or update != "NO ACTION" or key not in missing_keys:
                raise Unsupported
            if action == "SET NULL" and source in required_values:
                raise Unsupported
            missing_keys.remove(key)
        if set(required.split()) != {c[0] for c in columns} or set(primary.split()) != {
            name for name, _, pk in columns if pk
        }:
            raise Unsupported
        result[table] = sorted(columns)
    if missing_keys:
        raise Unsupported
    if "alembic_version" in tables and db.execute(
        "SELECT version_num FROM alembic_version"
    ).fetchmany(2) != [(REVISION,)]:
        raise Unsupported
    return result


def validate_rows(db: sqlite3.Connection, schema: Schema) -> None:
    """Reject incomplete identities and malformed JSON before copying a snapshot."""
    for table, columns in schema.items():
        checks = [f'"{name}" IS NULL' for name, _, pk in columns if pk]
        checks.extend(
            f'("{name}" IS NOT NULL AND NOT json_valid("{name}"))'
            for name, kind, _ in columns
            if kind.upper() == "JSON"
        )
        if db.execute(f'SELECT 1 FROM "{table}" WHERE {" OR ".join(checks)} LIMIT 1').fetchone():
            raise StorageError("資料列識別或結構化內容無法核對。")
