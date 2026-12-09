"""调度状态持久化：只保存每日额度和 Cron 时间戳，**不保存队列**。

文件位置 (按优先级)：

1. 环境变量 ``AUTOWSGR_DATA_DIR`` 指向的目录；
2. ``POST /api/system/start`` 传入的 ``config_path`` (``usersettings.yaml``) 所在目录；
3. 后端进程的当前工作目录。

文件名为 ``scheduler_state.json``。
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

from autowsgr.infra.logger import get_logger


_log = get_logger('scheduler.service')

DATA_DIR_ENV = 'AUTOWSGR_DATA_DIR'
STATE_FILE_NAME = 'scheduler_state.json'
STATE_VERSION = 1


def resolve_data_dir(config_path: str | os.PathLike[str] | None = None) -> Path:
    """确定调度状态文件所在目录。"""
    env_dir = os.environ.get(DATA_DIR_ENV)
    if env_dir:
        return Path(env_dir).expanduser()
    if config_path:
        return Path(config_path).expanduser().resolve().parent
    return Path.cwd()


class StateStore:
    """线程安全的 JSON 键值存储，按顶层分区读写。"""

    def __init__(self, path: Path | None) -> None:
        self._path = path
        self._lock = threading.Lock()
        self._data: dict[str, Any] = self._load()

    @classmethod
    def in_memory(cls) -> StateStore:
        """不落盘的存储 (测试或尚未确定数据目录时使用)。"""
        return cls(None)

    @classmethod
    def for_data_dir(cls, data_dir: Path) -> StateStore:
        return cls(data_dir / STATE_FILE_NAME)

    @property
    def path(self) -> Path | None:
        return self._path

    def _load(self) -> dict[str, Any]:
        if self._path is None or not self._path.exists():
            return {'version': STATE_VERSION}
        try:
            data = json.loads(self._path.read_text(encoding='utf-8'))
        except (OSError, ValueError) as error:
            _log.warning('[Scheduler] 调度状态文件读取失败，将重新开始: {}', error)
            return {'version': STATE_VERSION}
        if not isinstance(data, dict) or data.get('version') != STATE_VERSION:
            return {'version': STATE_VERSION}
        return data

    def get(self, section: str) -> dict[str, Any]:
        with self._lock:
            value = self._data.get(section)
            return dict(value) if isinstance(value, dict) else {}

    def set(self, section: str, value: dict[str, Any]) -> None:
        with self._lock:
            self._data[section] = value
            self._flush()

    def _flush(self) -> None:
        if self._path is None:
            return
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(self._path.suffix + '.tmp')
            tmp.write_text(
                json.dumps(self._data, ensure_ascii=False, indent=2),
                encoding='utf-8',
            )
            tmp.replace(self._path)
        except OSError as error:
            _log.warning('[Scheduler] 调度状态写入失败: {}', error)
