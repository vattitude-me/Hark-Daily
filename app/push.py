"""Web Push (VAPID) notifications: key storage and sending."""
from __future__ import annotations

import base64
import json
import logging
import re

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from py_vapid import Vapid
from pywebpush import WebPushException, webpush

from .config import Config

log = logging.getLogger(__name__)

# Official Web Push services (Chrome/FCM, Firefox/Mozilla, Safari/Apple, Edge/WNS)
_ALLOWED_PUSH_HOSTS = re.compile(
    r"^https://([a-zA-Z0-9.-]+\.)?(push\.services\.mozilla\.com|googleapis\.com|push\.apple\.com|notify\.windows\.com)(:\d+)?(/.*)?$",
    re.IGNORECASE,
)


def is_safe_push_endpoint(endpoint: str) -> bool:
    """Validates that a push endpoint belongs to a recognized browser push service (prevents SSRF & VAPID leakage)."""
    if not endpoint or not isinstance(endpoint, str):
        return False
    return bool(_ALLOWED_PUSH_HOSTS.match(endpoint.strip()))


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def load_keys(cfg: Config) -> dict:
    """VAPID key pair, generated once and kept in the data directory."""
    if cfg.vapid_private_key and cfg.vapid_public_key:
        return {"private_pem": cfg.vapid_private_key.replace("\\n", "\n"),
                "public_key": cfg.vapid_public_key.strip()}
    path = cfg.data_dir / "vapid.json"
    if path.exists():
        return json.loads(path.read_text())
    key = ec.generate_private_key(ec.SECP256R1())
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption()).decode()
    public = key.public_key().public_bytes(serialization.Encoding.X962,
                                           serialization.PublicFormat.UncompressedPoint)
    keys = {"private_pem": private, "public_key": _b64(public)}
    path.write_text(json.dumps(keys))
    path.chmod(0o600)
    return keys


def send(cfg: Config, subscriptions: list[dict], title: str, body: str, url: str = "/") -> tuple[int, list[str]]:
    """Push to each subscription. Returns (sent, endpoints the push service says are gone)."""
    if not subscriptions:
        return 0, []
    vapid = Vapid.from_pem(load_keys(cfg)["private_pem"].encode())
    payload = json.dumps({"title": title, "body": body, "url": url})
    sent, gone = 0, []
    for sub in subscriptions:
        endpoint = (sub.get("endpoint") or "").strip()
        if not is_safe_push_endpoint(endpoint):
            log.warning("Skipping untrusted or malformed push endpoint: %s", endpoint)
            continue
        p256dh = (sub.get("p256dh") or "").strip()
        if not p256dh or len(p256dh) > 120:
            log.warning("Skipping malformed push subscription (invalid p256dh length=%d): %s", len(p256dh), endpoint)
            continue
        try:
            webpush(
                subscription_info={"endpoint": endpoint, "keys": {"p256dh": sub["p256dh"], "auth": sub["auth"]}},
                data=payload, vapid_private_key=vapid, vapid_claims={"sub": cfg.vapid_subject},
                ttl=6 * 3600,
            )
            sent += 1
        except WebPushException as exc:
            status = getattr(exc.response, "status_code", None)
            if status in (404, 410):
                gone.append(sub["endpoint"])
            else:
                log.warning("Push failed (%s): %s", status, exc)
        except Exception as exc:  # noqa: BLE001 - never let a notification break a build
            log.warning("Push failed: %s", exc)
    return sent, gone


def push_and_prune(
    cfg: Config,
    store,
    subscriptions: list[dict],
    title: str,
    body: str,
    *,
    url: str = "/",
    context: str = "push",
) -> int:
    """Send Web Push notifications, delete expired endpoints, and swallow transport errors."""
    if not subscriptions:
        return 0
    try:
        sent, gone = send(cfg, subscriptions, title, body) if url == "/" else send(cfg, subscriptions, title, body, url=url)
        for endpoint in gone:
            store.delete_push_subscription(endpoint)
        return sent
    except Exception as exc:  # noqa: BLE001
        log.warning("%s skipped: %s", context, exc)
        return 0
