"""每日额度 (GUI ``CampaignDailyQuota`` / ``NormalFightDailyQuota``)。

状态为 ``{date_key, completed: {key: n}}``，本机日期变化时清空。
"""

from __future__ import annotations

import math
from typing import TYPE_CHECKING


if TYPE_CHECKING:
    from collections.abc import Callable, Iterable

    from autowsgr.scheduler.service.store import StateStore


class _DailyCounter:
    def __init__(self, store: StateStore, section: str, today: Callable[[], str]) -> None:
        self._store = store
        self._section = section
        self._today = today
        self._date_key = ''
        self._completed: dict[str, int] = {}
        self._load()

    def _load(self) -> None:
        data = self._store.get(self._section)
        completed = data.get('completed')
        self._date_key = str(data.get('date_key') or '')
        self._completed = (
            {str(k): int(v) for k, v in completed.items() if isinstance(v, int)}
            if isinstance(completed, dict)
            else {}
        )
        self._ensure_today()

    def _ensure_today(self) -> None:
        today = self._today()
        if self._date_key != today:
            self._date_key = today
            self._completed = {}

    def _save(self) -> None:
        self._store.set(
            self._section,
            {'date_key': self._date_key, 'completed': dict(self._completed)},
        )

    def completed(self, key: str) -> int:
        self._ensure_today()
        return self._completed.get(key, 0)

    def set_completed(self, key: str, value: int) -> None:
        self._ensure_today()
        self._completed[key] = value
        self._save()

    def snapshot(self) -> tuple[str, dict[str, int]]:
        self._ensure_today()
        return self._date_key, dict(self._completed)


def _target(value: float) -> int:
    if not math.isfinite(value):
        return 1
    return max(1, math.trunc(value))


class CampaignDailyQuota:
    """战役每日额度，按战役名计数，完成数不超过目标。"""

    SECTION = 'campaign_quota'

    def __init__(self, store: StateStore, today: Callable[[], str]) -> None:
        self._counter = _DailyCounter(store, self.SECTION, today)

    @staticmethod
    def key(campaign_name: str) -> str:
        return campaign_name.strip().lower() or '__default__'

    def remaining(self, campaign_name: str, target: float) -> int:
        return max(0, _target(target) - self._counter.completed(self.key(campaign_name)))

    def mark_completed(self, campaign_name: str, target: float) -> int:
        key = self.key(campaign_name)
        limit = _target(target)
        self._counter.set_completed(key, min(limit, self._counter.completed(key) + 1))
        return self.remaining(campaign_name, target)

    def snapshot(self) -> tuple[str, dict[str, int]]:
        return self._counter.snapshot()


class NormalFightDailyQuota:
    """常规出击每日额度，按 ``normal_fight_task_key`` 计数，完成数不封顶。"""

    SECTION = 'normal_fight_quota'

    def __init__(self, store: StateStore, today: Callable[[], str]) -> None:
        self._counter = _DailyCounter(store, self.SECTION, today)

    def remaining(self, key: str, limit: int) -> int:
        return max(0, limit - self._counter.completed(key))

    def mark_completed(self, key: str, limit: int) -> int:
        self._counter.set_completed(key, self._counter.completed(key) + 1)
        return self.remaining(key, limit)

    def has_remaining(self, entries: Iterable[tuple[str, int]]) -> bool:
        return self.total_remaining(entries) > 0

    def total_remaining(self, entries: Iterable[tuple[str, int]]) -> int:
        seen: set[str] = set()
        total = 0
        for key, limit in entries:
            if key in seen:
                continue
            seen.add(key)
            total += self.remaining(key, limit)
        return total

    def snapshot(self) -> tuple[str, dict[str, int]]:
        return self._counter.snapshot()
