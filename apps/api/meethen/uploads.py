import hashlib
import re
from pathlib import Path

from fastapi import HTTPException, UploadFile

from .local_storage import StorageError, local_path, media_reference

# Uploaded recordings must be a local media container, including when probing only its duration.
RECORDING_FORMATS = "wav,mp3,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,flac,mpeg,aac"


def safe_name(filename: str | None, fallback: str) -> str:
    name = Path(filename or fallback).name
    clean = re.sub(r"[^\w.()\- ]+", "_", name, flags=re.UNICODE).strip(". ")
    return clean or fallback


def upload_target(root: Path, mid: str, suffix: str, *, teams: bool = False) -> tuple[str, Path]:
    reference = media_reference(mid, suffix, teams=teams)
    try:
        path = local_path(root / reference)
        if path.exists():
            raise StorageError("Upload destination already exists")
    except (StorageError, OSError) as error:
        raise HTTPException(409, "storage_error") from error
    return reference, path


async def save_upload(upload: UploadFile, destination: Path, max_bytes: int) -> str:
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    written = 0
    created = False
    try:
        try:
            with destination.open("xb") as target:
                created = True
                while chunk := await upload.read(1024 * 1024):
                    written += len(chunk)
                    if written > max_bytes:
                        raise HTTPException(
                            status_code=413, detail="Upload exceeds configured size limit"
                        )
                    digest.update(chunk)
                    target.write(chunk)
        finally:
            await upload.close()
    except BaseException:
        if created:
            destination.unlink(missing_ok=True)
        raise
    return digest.hexdigest()
