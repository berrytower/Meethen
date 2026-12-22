"""Per-user Windows Credential Manager. No plaintext storage fallback."""

from __future__ import annotations

import ctypes as c
import sys
from ctypes import wintypes as w

from fastapi import HTTPException


class Credential(c.Structure):
    _fields_ = [
        ("Flags", w.DWORD),
        ("Type", w.DWORD),
        ("TargetName", w.LPWSTR),
        ("Comment", w.LPWSTR),
        ("LastWritten", w.FILETIME),
        ("CredentialBlobSize", w.DWORD),
        ("CredentialBlob", c.c_void_p),
        ("Persist", w.DWORD),
        ("AttributeCount", w.DWORD),
        ("Attributes", c.c_void_p),
        ("TargetAlias", w.LPWSTR),
        ("UserName", w.LPWSTR),
    ]


class CredentialStore:
    def _target(self, ref: str) -> tuple[c.CDLL, str]:
        if sys.platform != "win32":
            raise HTTPException(503, "credential_store_unavailable")
        return c.windll.advapi32, "Meethen/provider/" + ref

    def save(self, ref: str, value: str) -> None:
        api, name = self._target(ref)
        buf = c.create_string_buffer(value.encode("utf8"))
        cred = Credential(
            Type=1,
            TargetName=name,
            CredentialBlobSize=len(buf) - 1,
            CredentialBlob=c.cast(buf, c.c_void_p),
            Persist=2,
            UserName="Meethen",
        )
        if not api.CredWriteW(c.byref(cred), 0):
            raise HTTPException(503, "credential_store_unavailable")

    def get(self, ref: str) -> str:
        api, name = self._target(ref)
        ptr = c.POINTER(Credential)()
        if not api.CredReadW(name, 1, 0, c.byref(ptr)):
            raise HTTPException(409, "credential_unavailable")
        try:
            return c.string_at(ptr.contents.CredentialBlob, ptr.contents.CredentialBlobSize).decode(
                "utf8"
            )
        finally:
            api.CredFree(ptr)

    def delete(self, ref: str) -> None:
        api, name = self._target(ref)
        if not api.CredDeleteW(name, 1, 0):
            if sys.platform == "win32" and c.GetLastError() == 1168:
                return
            raise HTTPException(503, "credential_store_unavailable")
