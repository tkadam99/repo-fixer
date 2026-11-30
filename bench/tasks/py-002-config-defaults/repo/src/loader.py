from collections.abc import Mapping

from .defaults import DEFAULTS, FIELD_ORDER
from .models import Config
from .validate import validate


def _lookup(raw: Mapping[str, object], key: str):
    return raw.get(key) or DEFAULTS[key]


def load_config(raw: Mapping[str, object]) -> Config:
    unknown = raw.keys() - DEFAULTS.keys()
    if unknown:
        raise ValueError(f"unknown config keys: {', '.join(sorted(unknown))}")
    config = Config(**{key: _lookup(raw, key) for key in FIELD_ORDER})
    return validate(config)
