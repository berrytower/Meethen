from datetime import timedelta
from pathlib import Path

import pytest
from meethen.models import EntityRevision, Meeting, TranscriptSegment
from sqlalchemy import URL, create_engine, select
from sqlalchemy.orm import Session

from .fixtures import riverbank_case
from .fixtures.product_rnd_case import MEETINGS
from .fixtures.trial_demo import PRODUCT_RND, RIVERBANK, seed_trial


def test_rnd_scenario_preserves_its_history_and_isolated_database(tmp_path: Path) -> None:
    database = tmp_path / "rnd.sqlite"
    assert seed_trial(database, PRODUCT_RND, MEETINGS)
    assert not seed_trial(database, PRODUCT_RND, MEETINGS)
    with pytest.raises(ValueError, match="其他資料庫"):
        seed_trial(database, RIVERBANK, riverbank_case.MEETINGS)

    engine = create_engine(URL.create("sqlite", database=str(database)))
    try:
        with Session(engine) as session:
            meetings = session.scalars(select(Meeting).order_by(Meeting.created_at)).all()
            assert len(meetings) == len(MEETINGS)
            assert meetings[-1].created_at - meetings[0].created_at >= timedelta(days=60)
            assert all(row.title.startswith("產品研發｜") for row in meetings)
            revisions = set(session.scalars(select(EntityRevision.id)))
            cited = {
                revision
                for evidence in session.scalars(select(TranscriptSegment.evidence))
                for revision in evidence.get("revision_ids", [])
            }
            assert revisions and cited == revisions
    finally:
        engine.dispose()
