from pathlib import Path
import os


def config_dir(home: Path) -> Path:
    return Path(os.getenv("RUSTCODE_CONFIG_DIR", home / ".config" / "rustcode"))
