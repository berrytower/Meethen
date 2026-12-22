import base64
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from meethen import main
from meethen.ai import responses
from meethen.ai.agents.meeting import SubscriptionMeetingAgent
from meethen.config import get_settings
from meethen.subscription import (
    DIRECT,
    ISSUER,
    RESOURCE,
    TOKEN_URL,
    ChatGPTAccount,
    SubscriptionError,
)

URL = "/api/v1/system/chatgpt"
HEADERS = {"X-Meethen-Account": "1"}


@pytest.fixture
def provider(tmp_path, monkeypatch):
    settings = get_settings().model_copy(update={"chatgpt_home": tmp_path / "account"})
    monkeypatch.setattr(main, "get_settings", lambda: settings)
    rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = jwt.algorithms.RSAAlgorithm.to_jwk(rsa_key.public_key(), as_dict=True)
    remote = {
        "nonce": "",
        "grant": f"openid resource.invoke {DIRECT}",
        "refresh_calls": 0,
        "expires": 3600,
        "subject": "person",
        "revoked": False,
    }

    def get(url, **kwargs):
        if url.endswith("/.well-known/jwks.json"):
            body = {"keys": [dict(public, kid="test", alg="RS256")]}
        elif url.endswith("openid-configuration"):
            body = {"revocation_endpoint": ISSUER + "/revoke"}
        else:
            assert url == RESOURCE + "/models"
            assert kwargs["headers"]["Authorization"] in ("Bearer access", "Bearer renewed")
            body = {
                "models": [
                    {"slug": "model-b", "display_name": "Model B", "visibility": "list"},
                    {"slug": "hidden", "visibility": "hide"},
                    {"slug": "model-a", "visibility": "list"},
                ]
            }
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    def post(url, *, data, **kwargs):
        if url == ISSUER + "/revoke":
            assert data["token"] in ("renewable", "rotated")
            remote["revoked"] = True
            return httpx.Response(200, request=httpx.Request("POST", url))
        assert url == TOKEN_URL and data["resource"] == RESOURCE
        if data["grant_type"] == "refresh_token":
            remote["refresh_calls"] += 1
            assert data["refresh_token"] == "renewable" and "scope" not in data
            body = dict(
                access_token="renewed",
                refresh_token="rotated",
                expires_in=3600,
                token_type="Bearer",
            )
        else:
            assert (
                data["client_id"] == "issued-client"
                and data["redirect_uri"] == "http://127.0.0.1:8000/auth/callback"
            )
            assert (
                base64.urlsafe_b64encode(hashlib.sha256(data["code_verifier"].encode()).digest())
                .rstrip(b"=")
                .decode()
                == remote["challenge"]
            )
            now = int(time.time())
            identity = jwt.encode(
                dict(
                    iss=ISSUER,
                    aud=data["client_id"],
                    iat=now,
                    exp=now + 3600,
                    sub=remote["subject"],
                    nonce=remote["nonce"],
                    email="person@example.test",
                ),
                rsa_key,
                algorithm="RS256",
                headers={"kid": "test"},
            )
            body = dict(
                access_token="access",
                id_token=identity,
                refresh_token="renewable",
                expires_in=remote["expires"],
                scope=remote["grant"],
                token_type="Bearer",
            )
        return httpx.Response(200, json=body, request=httpx.Request("POST", url))

    monkeypatch.setattr("meethen.subscription.httpx.get", get)
    monkeypatch.setattr("meethen.subscription.httpx.post", post)
    return settings, remote


def begin(client, remote, profile=None):
    assert client.post(URL + "/login", json={"profile": profile}).json()["status"] == "pending"
    link = client.get(URL + "/authorize", follow_redirects=False).headers["location"]
    parsed = urlsplit(link)
    assert parsed.netloc == "auth.openai.com"
    params = {k: v[0] for k, v in parse_qs(parsed.query).items()}
    assert params["client_id"] == (profile or "dynamic_agent_client")
    assert (
        ("agent_name_hint" not in params) if profile else (params["agent_name_hint"] == "Meethen")
    )
    assert (
        params["resource"] == RESOURCE
        and DIRECT in params["scope"].split()
        and params["code_challenge_method"] == "S256"
    )
    remote["nonce"] = params["nonce"]
    remote["challenge"] = params["code_challenge"]
    return params


def finish(client, attempt, **changes):
    params = {
        "code": "test-code",
        "state": attempt["state"],
        "client_id": "issued-client",
        **changes,
    }
    return client.get("/auth/callback", params=params, follow_redirects=False)


def test_consent_model_catalog_rotation_and_logout(provider):
    settings, remote = provider
    with TestClient(main.app, base_url="http://localhost", headers=HEADERS) as client:
        assert client.get(URL + "/models").status_code == 409
        first = begin(client, remote)
        assert finish(client, first, state="forged").status_code == 400
        assert client.get(URL).json()["status"] == "pending"
        assert client.post(URL + "/cancel").json()["status"] == "disconnected"
        assert finish(client, first).status_code == 400
        remote["expires"] = 4
        attempt = begin(client, remote)
        assert finish(client, attempt).status_code == 303
        assert finish(client, attempt).status_code == 400
        state = client.get(URL)
        assert (
            state.json()["email"] == "person@example.test" and state.json()["status"] == "connected"
        )
        assert "renewable" not in state.text and "access_token" not in state.text
        with ThreadPoolExecutor(2) as pool:
            results = list(
                pool.map(lambda _: ChatGPTAccount(settings).bearer("issued-client"), range(2))
            )
        assert results == [("issued-client", "renewed")] * 2 and remote["refresh_calls"] == 1
        assert [m["id"] for m in client.get(URL + "/models").json()] == ["model-b", "model-a"]
        assert client.post(URL + "/logout").json()["status"] == "disconnected" and remote["revoked"]
        assert client.get(URL + "/models").status_code == 409
        returning = begin(client, remote, "issued-client")
        assert returning["ext_agent_host_id"] == first["ext_agent_host_id"]
        assert "id_token_hint" not in returning
        assert finish(client, returning, client_id="other").status_code == 303
        assert client.get(URL).json()["status"] == "disconnected"


def test_missing_scope_and_wrong_nonce_cannot_authorize_analysis(provider):
    _, remote = provider
    with TestClient(main.app, base_url="http://127.0.0.1", headers=HEADERS) as client:
        attempt = begin(client, remote)
        remote["nonce"] = "incorrect"
        finish(client, attempt)
        assert client.get(URL).json()["problem"] == "login_failed"
        attempt = begin(client, remote)
        remote["grant"] = "openid profile email"
        finish(client, attempt)
        assert client.get(URL).json()["problem"] == "plan_disabled"
        assert client.get(URL + "/models").status_code == 409
        assert (
            client.post(
                "/api/v1/meetings",
                data={"analysis_provider": "codex"},
                files={"media": ("test.wav", b"audio")},
            ).status_code
            == 409
        )
        assert client.get(URL, headers={"origin": "https://elsewhere.example"}).status_code == 403


@pytest.mark.parametrize("terminal", ["completed", "failed", "interrupted", "redirect"])
def test_worker_streams_direct_responses_only_for_bound_account(provider, monkeypatch, terminal):
    settings, remote = provider
    with TestClient(main.app, base_url="http://localhost", headers=HEADERS) as client:
        finish(client, begin(client, remote))

        def infer(request):
            assert (
                str(request.url) == RESOURCE + "/responses"
                and request.headers["authorization"] == "Bearer access"
            )
            body = json.loads(request.content)
            assert body["model"] == "model-a" and body["store"] is False and body["stream"] is True
            assert (
                "Meethen" in body["instructions"]
                and "synthetic passage" not in body["instructions"]
            )
            assert (
                "synthetic passage" in body["input"][0]["content"]
                and body["input"][0]["role"] == "user"
            )
            assert body["text"]["format"]["strict"] and "tools" not in body
            if terminal == "redirect":
                return httpx.Response(307, headers={"Location": "https://other.example.test"})
            result = json.dumps(
                {
                    "summary": "Done",
                    "decisions": [
                        {"statement": "Unsupported", "evidence_segment_ids": ["missing"]}
                    ],
                }
            )
            events = [{"type": "response.output_text.delta", "delta": result}]
            if terminal == "completed":
                events.append({"type": "response.completed", "response": {"output": []}})
            if terminal == "failed":
                events.append(
                    {
                        "type": "response.failed",
                        "response": {
                            "error": {
                                "code": "subscription_sharing_usage_limit_exceeded",
                                "message": "limit",
                            }
                        },
                    }
                )
            sse = "".join("data: " + json.dumps(e) + "\n\n" for e in events)
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse)

        monkeypatch.setattr(
            responses,
            "DefaultAsyncHttpxClient",
            lambda **kw: httpx.AsyncClient(
                **kw, transport=httpx.MockTransport(infer), trust_env=False
            ),
        )
        agent = SubscriptionMeetingAgent(settings, "model-a", "issued-client")
        rows = [
            dict(
                id="s1",
                sequence=1,
                text="synthetic passage",
                start_ms=0,
                end_ms=100,
                speaker="Speaker",
            )
        ]
        with pytest.raises(SubscriptionError):
            SubscriptionMeetingAgent(settings, "model-a", "different-account").analyze(rows, [])
        if terminal == "completed":
            analysis = agent.analyze(rows, [])
            assert analysis.summary == "Done" and not analysis.decisions
        elif terminal == "redirect":
            with pytest.raises(RuntimeError, match="HTTP 307"):
                agent.analyze(rows, [])
        else:
            with pytest.raises(RuntimeError, match=r"usage_limit_exceeded|before completion"):
                agent.analyze(rows, [])
        client.post(URL + "/logout")
        with pytest.raises(SubscriptionError):
            agent.analyze(rows, [])
