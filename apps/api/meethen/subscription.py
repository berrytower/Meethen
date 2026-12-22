"""Per-installation Sign in with ChatGPT credentials shared by the API and worker."""

from __future__ import annotations

import base64
import hashlib
import os
import secrets
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from pydantic import BaseModel, Field

from .config import Settings

ISSUER = "https://auth.openai.com"
RESOURCE = "https://api.openai.com/v1"
TOKEN_URL = ISSUER + "/api/accounts/oauth/token"
DIRECT = "chatgpt.tokens.use.direct"
SCOPES = f"openid profile email offline_access resource.invoke {DIRECT}"
NEW_CLIENT = "dynamic_agent_client"


class SubscriptionError(RuntimeError):
    def __init__(self, detail: str, status: int = 409):
        super().__init__(detail)
        self.status = status


class Profile(BaseModel):
    subject: str
    email: str
    access: str = ""
    refresh: str = ""
    identity: str = ""
    expires: float = 0
    scopes: list[str] = Field(default_factory=list)

    def clear(self) -> None:
        self.access = self.refresh = self.identity = ""
        self.expires = 0
        self.scopes = []


class Login(BaseModel):
    client: str
    redirect: str
    state: str = Field(default_factory=lambda: secrets.token_urlsafe(32))
    nonce: str = Field(default_factory=lambda: secrets.token_urlsafe(32))
    verifier: str = Field(default_factory=lambda: secrets.token_urlsafe(64))
    expires: float = Field(default_factory=lambda: time.time() + 600)


class Installation(BaseModel):
    host: str = Field(default_factory=lambda: uuid.uuid4().urn)
    # Changes at the start of each login, even when the same account returns.
    generation: str = Field(default_factory=lambda: secrets.token_hex(16))
    profiles: dict[str, Profile] = Field(default_factory=dict)
    active: str | None = None
    pending: Login | None = None
    problem: str | None = None


class SavedAccount(BaseModel):
    id: str
    email: str


class AccountState(BaseModel):
    status: Literal["disconnected", "pending", "connected"]
    email: str | None = None
    account_id: str | None = None
    profiles: list[SavedAccount] = Field(default_factory=list)
    verification_url: str | None = None
    problem: str | None = None


class AnalysisModel(BaseModel):
    id: str
    name: str
    is_default: bool
    levels: tuple[str, ...] | None = Field(default=None, exclude=True)


def _reasoning_levels(row: dict[str, Any]) -> tuple[str, ...] | None:
    if "supported_reasoning_levels" not in row:
        return None
    levels = row["supported_reasoning_levels"]
    if not isinstance(levels, list):
        return ()
    values = (entry.get("effort") if isinstance(entry, dict) else entry for entry in levels)
    return tuple(value for value in values if isinstance(value, str))


@dataclass(frozen=True)
class Authorization:
    account_id: str
    generation: str
    email: str


def _verified_identity(raw: str, client: str, nonce: str) -> dict[str, Any]:
    response = httpx.get(ISSUER + "/.well-known/jwks.json", timeout=10)
    response.raise_for_status()
    keys = jwt.PyJWKSet.from_dict(response.json())
    key = keys[jwt.get_unverified_header(raw)["kid"]]
    claims = jwt.decode(
        raw,
        key.key,
        algorithms=["RS256"],
        audience=client,
        issuer=ISSUER,
        options={"require": ["exp", "iat", "sub", "nonce", "iss", "aud"]},
    )
    if not secrets.compare_digest(claims["nonce"], nonce) or claims.get("azp", client) != client:
        raise ValueError("Invalid OAuth identity")
    return claims


def _update_tokens(profile: Profile, tokens: dict[str, Any]) -> None:
    if tokens.get("token_type", "").lower() != "bearer" or not tokens.get("access_token"):
        raise ValueError("Invalid token response")
    profile.access = tokens["access_token"]
    profile.expires = time.time() + int(tokens["expires_in"])
    profile.refresh = tokens.get("refresh_token", profile.refresh)
    if "scope" in tokens:
        profile.scopes = tokens["scope"].split()


class ChatGPTAccount:
    def __init__(self, settings: Settings) -> None:
        self.home = settings.chatgpt_home.expanduser()
        self.redirect = f"http://127.0.0.1:{settings.port}/auth/callback"

    @contextmanager
    def _store(self, *, create: bool = False) -> Iterator[Installation]:
        path = self.home / "subscription.sqlite3"
        # Only an explicit sign-in needs to initialize account storage.
        if not create and not path.exists():
            yield Installation()
            return
        self.home.mkdir(parents=True, mode=0o700, exist_ok=True)
        os.close(os.open(path, os.O_CREAT | os.O_RDWR, 0o600))
        with closing(sqlite3.connect(path, timeout=45)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("BEGIN IMMEDIATE")
            db.execute(
                "CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY, data TEXT NOT NULL)"
            )
            row = db.execute("SELECT data FROM installation WHERE id=1").fetchone()
            try:
                store = Installation.model_validate_json(row[0]) if row else Installation()
            except ValueError:
                # Validation diagnostics may contain credentials. Leave the original record intact.
                raise SubscriptionError("Cannot read the saved ChatGPT connection.", 503) from None
            if store.pending and store.pending.expires <= time.time():
                store.pending = None
                store.problem = "login_failed"
            yield store
            data = store.model_dump_json()
            if not row or data != row[0]:
                db.execute("INSERT OR REPLACE INTO installation VALUES (1,?)", (data,))

    def authorization(self) -> Authorization | None:
        """Local snapshot only. Never expose access tokens to preview or consent storage."""
        with self._store() as store:
            profile = store.profiles.get(store.active or "")
            if (
                store.pending
                or not store.active
                or not profile
                or not profile.access
                or DIRECT not in profile.scopes
            ):
                return None
            return Authorization(store.active, store.generation, profile.email)

    def status(self) -> AccountState:
        with self._store() as store:
            profile = store.profiles.get(store.active or "")
            return AccountState(
                status="pending"
                if store.pending
                else "connected"
                if profile and profile.access and DIRECT in profile.scopes
                else "disconnected",
                account_id=store.active,
                email=profile.email if profile else None,
                profiles=[SavedAccount(id=i, email=p.email) for i, p in store.profiles.items()],
                problem=store.problem,
                verification_url="/api/v1/system/chatgpt/authorize" if store.pending else None,
            )

    def login(self, saved: str | None = None) -> AccountState:
        with self._store(create=True) as store:
            if saved and saved not in store.profiles:
                raise SubscriptionError("Unknown saved ChatGPT account.")
            if (
                not store.pending
                or store.pending.client != (saved or NEW_CLIENT)
                or store.pending.redirect != self.redirect
            ):
                store.generation = secrets.token_hex(16)
                store.pending = Login(client=saved or NEW_CLIENT, redirect=self.redirect)
            store.problem = None
        return self.status()

    def authorization_url(self) -> str:
        with self._store() as store:
            attempt = store.pending
            if not attempt or attempt.redirect != self.redirect:
                raise SubscriptionError("Start a new ChatGPT sign-in.")
            challenge = (
                base64.urlsafe_b64encode(hashlib.sha256(attempt.verifier.encode()).digest())
                .rstrip(b"=")
                .decode()
            )
            params = dict(
                client_id=attempt.client,
                ext_agent_host_id=store.host,
                response_type="code",
                resource=RESOURCE,
                redirect_uri=attempt.redirect,
                scope=SCOPES,
                state=attempt.state,
                nonce=attempt.nonce,
                code_challenge_method="S256",
                code_challenge=challenge,
            )
            if attempt.client == NEW_CLIENT:
                params["agent_name_hint"] = "Meethen"
            else:
                profile = store.profiles[attempt.client]
                params["login_hint"] = profile.email
                if profile.identity:
                    params["id_token_hint"] = profile.identity
                if profile.access and DIRECT not in profile.scopes:
                    params["prompt"] = "consent"
        return ISSUER + "/api/accounts/authorize?" + urlencode(params)

    def cancel(self) -> AccountState:
        with self._store() as store:
            store.pending = None
            store.problem = None
        return self.status()

    def callback(self, state: str, code: str, issued: str, error: str) -> None:
        with self._store() as store:
            attempt = store.pending
            if (
                not attempt
                or attempt.redirect != self.redirect
                or not secrets.compare_digest(state.encode(), attempt.state.encode())
            ):
                raise SubscriptionError("This sign-in attempt expired or does not match.", 400)
            store.pending = None
            store.problem = "login_failed"
            client = issued or attempt.client
            if (
                error
                or not code
                or not client
                or client == NEW_CLIENT
                or (attempt.client != NEW_CLIENT and client != attempt.client)
            ):
                return
            try:
                reply = httpx.post(
                    TOKEN_URL,
                    data=dict(
                        grant_type="authorization_code",
                        client_id=client,
                        code=code,
                        code_verifier=attempt.verifier,
                        redirect_uri=attempt.redirect,
                        resource=RESOURCE,
                    ),
                    timeout=15,
                )
                reply.raise_for_status()
                tokens = reply.json()
                claims = _verified_identity(tokens["id_token"], client, attempt.nonce)
                previous = store.profiles.get(client)
                if previous and previous.subject != claims["sub"]:
                    return
                profile = Profile(
                    subject=claims["sub"],
                    email=claims.get("email") or claims["sub"],
                    identity=tokens["id_token"],
                )
                _update_tokens(profile, tokens)
                store.profiles[client] = profile
                store.active = client
                store.problem = None if DIRECT in profile.scopes else "plan_disabled"
            except (httpx.HTTPError, jwt.PyJWTError, TypeError, ValueError, KeyError):
                return

    def logout(self) -> AccountState:
        with self._store() as store:
            profile = store.profiles.get(store.active or "")
            store.problem = None
            if profile and profile.refresh:
                try:
                    metadata = httpx.get(ISSUER + "/.well-known/openid-configuration", timeout=8)
                    metadata.raise_for_status()
                    endpoint = metadata.json()["revocation_endpoint"]
                    if (
                        urlsplit(endpoint).netloc != "auth.openai.com"
                        or urlsplit(endpoint).scheme != "https"
                    ):
                        raise ValueError("Invalid revocation endpoint")
                    reply = httpx.post(
                        endpoint,
                        data={
                            "client_id": store.active,
                            "token": profile.refresh,
                            "token_type_hint": "refresh_token",
                        },
                        timeout=8,
                    )
                    reply.raise_for_status()
                except (httpx.HTTPError, ValueError, KeyError):
                    store.problem = "revocation_unconfirmed"
            if profile:
                profile.clear()
            store.pending = None
            store.active = None
            store.generation = secrets.token_hex(16)
        return self.status()

    def bearer(self, expected: str | None = None, rejected: str | None = None) -> tuple[str, str]:
        with self._store() as store:
            client = store.active
            profile = store.profiles.get(client or "")
            if (
                store.pending is not None
                or not client
                or (expected and client != expected)
                or not profile
                or not profile.access
                or DIRECT not in profile.scopes
            ):
                raise SubscriptionError("Connect the ChatGPT account authorized for this meeting.")
            if profile.expires > time.time() + 60 and profile.access != rejected:
                return client, profile.access
            if profile.refresh:
                try:
                    response = httpx.post(
                        TOKEN_URL,
                        data=dict(
                            client_id=client,
                            resource=RESOURCE,
                            grant_type="refresh_token",
                            refresh_token=profile.refresh,
                        ),
                        timeout=12,
                    )
                    if (
                        response.status_code != 400
                        or response.json().get("error") != "invalid_grant"
                    ):
                        response.raise_for_status()
                        _update_tokens(profile, response.json())
                        if DIRECT in profile.scopes:
                            return client, profile.access
                except (httpx.HTTPError, ValueError, KeyError):
                    raise SubscriptionError(
                        "Could not renew the ChatGPT connection. Try again.", 503
                    ) from None
            profile.clear()
            store.problem = "login_failed"
        raise SubscriptionError("Reconnect ChatGPT to continue.")

    def catalog(self) -> tuple[str, list[AnalysisModel]]:
        client, token = self.bearer()
        try:
            response = httpx.get(
                RESOURCE + "/models", headers={"Authorization": f"Bearer {token}"}, timeout=12
            )
            if response.status_code == 401:
                _, token = self.bearer(client, rejected=token)
                response = httpx.get(
                    RESOURCE + "/models", headers={"Authorization": f"Bearer {token}"}, timeout=12
                )
            response.raise_for_status()
            items: list[AnalysisModel] = []
            for row in response.json()["models"]:
                if row.get("visibility") == "list" and "text" in (
                    row.get("input_modalities") or ["text"]
                ):
                    items.append(
                        AnalysisModel(
                            id=row["slug"],
                            name=row.get("display_name") or row["slug"],
                            is_default=not items,
                            levels=_reasoning_levels(row),
                        )
                    )
            return client, items
        except (httpx.HTTPError, KeyError, TypeError, ValueError):
            raise SubscriptionError(
                "Could not load models for this ChatGPT plan. Check the connection and retry.", 503
            ) from None
