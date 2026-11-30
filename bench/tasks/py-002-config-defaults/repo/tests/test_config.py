import pytest

from src.env import config_from_env, parse_bool, parse_int
from src.loader import load_config
from src.models import Config


def test_empty_config():
    assert load_config({}) == Config("localhost", 8080, 3, 30, False)


def test_config_overrides():
    config = load_config({"host": "example.net", "port": 9000, "timeout": 15})

    assert config == Config("example.net", 9000, 3, 15, False)


def test_unknown_key():
    with pytest.raises(ValueError, match="unknown config keys: region"):
        load_config({"region": "west"})


def test_port_out_of_range():
    with pytest.raises(ValueError, match="port"):
        load_config({"port": 70000})


def test_negative_retries():
    with pytest.raises(ValueError, match="retries"):
        load_config({"retries": -1})


def test_negative_timeout():
    with pytest.raises(ValueError, match="timeout"):
        load_config({"timeout": -5})


def test_parse_bool():
    assert parse_bool("1") is True
    assert parse_bool("true") is True
    assert parse_bool("No") is False
    with pytest.raises(ValueError):
        parse_bool("maybe")


def test_parse_int():
    assert parse_int("8080") == 8080
    with pytest.raises(ValueError):
        parse_int("many")


def test_config_from_env():
    config = config_from_env(
        {
            "APP_HOST": "example.net",
            "APP_PORT": "9000",
            "APP_TIMEOUT": "15",
            "APP_DEBUG": "yes",
        }
    )

    assert config == {"host": "example.net", "port": 9000, "timeout": 15, "debug": True}


def test_zero_retries_is_kept():
    assert load_config({"retries": 0}).retries == 0
