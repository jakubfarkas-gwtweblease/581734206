"""Authenticated encryption for operational state in a public repository."""
import base64
import json
import os
import zlib

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

AAD = b"encrypted-checkpoint-v2"


def key_from_text(text):
    try:
        key = base64.b64decode(text, validate=True)
    except Exception:
        raise ValueError("Invalid state key") from None
    if len(key) != 32:
        raise ValueError("Invalid state key")
    return key


def seal(payload, key):
    nonce = os.urandom(12)
    plaintext = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    ciphertext = AESGCM(key).encrypt(nonce, zlib.compress(plaintext), AAD)
    return json.dumps({"schema": 2, "nonce": base64.b64encode(nonce).decode(),
                       "ciphertext": base64.b64encode(ciphertext).decode()},
                      separators=(",", ":")).encode()


def unseal(raw, key):
    try:
        body = json.loads(raw)
        if body.get("schema") != 2:
            raise ValueError()
        nonce = base64.b64decode(body["nonce"], validate=True)
        ciphertext = base64.b64decode(body["ciphertext"], validate=True)
        if len(nonce) != 12:
            raise ValueError()
        plaintext = AESGCM(key).decrypt(nonce, ciphertext, AAD)
        return json.loads(zlib.decompress(plaintext))
    except Exception:
        raise ValueError("Encrypted state authentication failed") from None
