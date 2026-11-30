from .models import Config


def validate(config: Config) -> Config:
    if not 1 <= config.port <= 65535:
        raise ValueError("port must be between 1 and 65535")
    if config.retries < 0:
        raise ValueError("retries must be non-negative")
    if config.timeout <= 0:
        raise ValueError("timeout must be positive")
    if not config.host:
        raise ValueError("host must not be empty")
    return config
