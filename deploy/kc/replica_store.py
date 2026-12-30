"""A transactional, per-scope copy of coordinator memory for KC reads."""

from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, PositiveInt, field_validator, model_validator


class Entry(BaseModel):
    """Mirror the plugin's shared/bots.ts memory schema. Preserve optional metadata."""

    model_config = ConfigDict(extra="allow", strict=True)

    id: str = Field(min_length=1, max_length=160)
    eventId: str | None = Field(default=None, max_length=256)
    provenance: str | None = Field(default=None, max_length=1024)
    uri: str = Field(min_length=1, max_length=200)
    category: Literal["preferences", "facts", "events", "experience", "rules"]
    l0: str = Field(max_length=200)
    l1: str = Field(max_length=1200)
    l2: str = Field(max_length=32_000)
    tags: list[str] = Field(max_length=10)
    entities: list[str] = Field(max_length=12)
    importance: int = Field(ge=1, le=5)
    pinned: bool
    source: Literal["bot", "user"]
    expiresAt: str | None = None
    archived: bool
    revision: PositiveInt
    createdAt: str
    updatedAt: str
    accessCount: int = Field(ge=0)
    history: list[dict[str, Any]]


class Change(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(min_length=1, max_length=160)
    entry: Entry | None


class Batch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: str = Field(min_length=1, max_length=256)
    seq: PositiveInt
    opId: str = Field(min_length=1, max_length=512)
    changes: list[Change]
    reset: bool = False
    grantVersion: PositiveInt | None = None
    tombstones: list[Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]] = Field(default_factory=list)

    @field_validator("scope")
    @classmethod
    def valid_scope(cls, value: str) -> str:
        if not value.strip() or not value.isprintable():
            raise ValueError("Invalid scope")
        return value

    @model_validator(mode="after")
    def consistent_changes(self) -> "Batch":
        seen = set()
        for change in self.changes:
            if change.id in seen or (change.entry and change.id != change.entry.id):
                raise ValueError("Invalid change identity")
            seen.add(change.id)
        return self


def encoded(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, allow_nan=False,
                      separators=(",", ":"), sort_keys=True).encode("utf-8")


def digest(entries: list[dict]) -> str:
    # Match JavaScript string ordering, including IDs outside the BMP.
    pairs = sorted(((e["id"], e["revision"]) for e in entries),
                   key=lambda item: item[0].encode("utf-16be"))
    return sha256(encoded(pairs)).hexdigest()


def event_key(entry: dict) -> str:
    return sha256((entry.get("eventId") or entry["id"]).encode()).hexdigest()


def active(entry: dict, now: datetime) -> bool:
    if entry["archived"]:
        return False
    if not entry.get("expiresAt"):
        return True
    try:
        expiry = datetime.fromisoformat(entry["expiresAt"])
        if expiry.tzinfo is None:
            expiry = expiry.replace(tzinfo=timezone.utc)
        return expiry > now
    except ValueError:
        return False


class Replica:
    def __init__(self, data: Path):
        data.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.path = data / "replica.sqlite3"
        with closing(self.connect()) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS scopes (
                    scope TEXT PRIMARY KEY, seq INTEGER NOT NULL, grants INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS receipts (
                    scope TEXT, op TEXT, seq INTEGER, checksum TEXT,
                    PRIMARY KEY(scope, op)
                );
                CREATE TABLE IF NOT EXISTS records (
                    scope TEXT, id TEXT, body BLOB, seq INTEGER,
                    PRIMARY KEY(scope, id)
                );
                CREATE TABLE IF NOT EXISTS forgotten (
                    scope TEXT, digest TEXT, PRIMARY KEY(scope, digest)
                );
            """)

    def connect(self):
        return sqlite3.connect(self.path, timeout=8)

    @staticmethod
    def head(db: sqlite3.Connection, scope: str) -> tuple[int, int]:
        return db.execute("SELECT seq, grants FROM scopes WHERE scope=?", (scope,)).fetchone() or (0, 1)

    def grant_version(self, scope: str) -> int:
        with closing(self.connect()) as db:
            return self.head(db, scope)[1]

    def publish(self, batch: Batch) -> tuple[int, dict]:
        """Commit visibility, tombstones and the operation receipt as one revision."""
        checksum = sha256(encoded(batch.model_dump(exclude_unset=True))).hexdigest()
        scope = batch.scope
        with closing(self.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            seq, grants = self.head(db, scope)
            receipt = db.execute("SELECT seq, checksum FROM receipts WHERE scope=? AND op=?",
                                 (scope, batch.opId)).fetchone()
            if receipt == (batch.seq, checksum):
                return 200, {"scope": scope, "seq": seq}
            version = batch.grantVersion or grants
            if receipt or batch.seq <= seq or version < grants:
                return 409, {"error": "conflict", "seq": seq}
            if not batch.reset and batch.seq != seq + 1:
                return 409, {"error": "gap", "seq": seq}
            removed = set(batch.tombstones)
            for item in batch.changes:
                old = db.execute("SELECT body FROM records WHERE scope=? AND id=?",
                                 (scope, item.id)).fetchone()
                if old and old[0]:
                    previous = json.loads(old[0])
                    if not item.entry:
                        removed.add(event_key(previous))
                    elif not batch.reset and previous["revision"] >= item.entry.revision:
                        return 409, {"error": "conflict", "seq": seq}
            for item in batch.changes:
                if item.entry:
                    key = event_key(item.entry.model_dump())
                    if key in removed or db.execute("SELECT 1 FROM forgotten WHERE scope=? AND digest=?",
                                                    (scope, key)).fetchone():
                        return 409, {"error": "conflict", "seq": seq}
            db.executemany("INSERT OR IGNORE INTO forgotten VALUES(?,?)",
                           ((scope, key) for key in removed))
            if batch.reset:
                db.execute("DELETE FROM records WHERE scope=?", (scope,))
            db.executemany(
                "INSERT OR REPLACE INTO records VALUES(?,?,?,?)",
                ((scope, item.id,
                  encoded(item.entry.model_dump(exclude_unset=True)) if item.entry else None,
                  batch.seq) for item in batch.changes),
            )
            db.execute("INSERT OR REPLACE INTO scopes VALUES(?,?,?)", (scope, batch.seq, version))
            db.execute("INSERT INTO receipts VALUES(?,?,?,?)", (scope, batch.opId, batch.seq, checksum))
        return 200, {"scope": scope, "seq": batch.seq}

    def snapshot(self, scope: str, grant_version: int | None = None) -> dict:
        """Read grants, cursor and entries in the same SQLite snapshot."""
        with closing(self.connect()) as db:
            db.execute("BEGIN")
            seq, grants = self.head(db, scope)
            if grant_version is not None and grants != grant_version:
                return {"error": "denied"}
            rows = db.execute("SELECT body FROM records WHERE scope=? AND body IS NOT NULL ORDER BY id",
                              (scope,))
            entries = [json.loads(row[0]) for row in rows]
            if grant_version is None:
                rows = db.execute("SELECT digest FROM forgotten WHERE scope=? ORDER BY digest", (scope,))
                return {"scope": scope, "seq": seq, "grantVersion": grants, "digest": digest(entries),
                        "entries": entries, "tombstones": [row[0] for row in rows]}
        now = datetime.now(timezone.utc)
        return {"scope": scope, "seq": seq, "entries": [e for e in entries if active(e, now)]}
