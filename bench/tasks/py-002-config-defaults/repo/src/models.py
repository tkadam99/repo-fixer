from dataclasses import dataclass


@dataclass(frozen=True)
class Config:
    host: str
    port: int
    retries: int
    timeout: int
    debug: bool
