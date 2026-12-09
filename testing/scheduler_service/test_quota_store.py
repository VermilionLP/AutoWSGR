"""每日额度与持久化位置。对应 GUI ``test-scheduler-domain.mjs`` 的额度段落。"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from autowsgr.scheduler.service.quota import CampaignDailyQuota, NormalFightDailyQuota
from autowsgr.scheduler.service.store import (
    DATA_DIR_ENV,
    STATE_FILE_NAME,
    StateStore,
    resolve_data_dir,
)


if TYPE_CHECKING:
    from pathlib import Path

    import pytest


class _Today:
    def __init__(self, value: str = '2026-12-09') -> None:
        self.value = value

    def __call__(self) -> str:
        return self.value


def test_normal_fight_quota_counts_persists_and_resets(tmp_path: Path) -> None:
    path = tmp_path / STATE_FILE_NAME
    today = _Today()
    quota = NormalFightDailyQuota(StateStore(path), today)
    assert quota.remaining('k', 2) == 2
    assert quota.mark_completed('k', 2) == 1

    reloaded = NormalFightDailyQuota(StateStore(path), today)
    assert reloaded.remaining('k', 2) == 1, '额度跨实例持久化'
    assert reloaded.total_remaining([('k', 2), ('k', 2), ('j', 3)]) == 4, '重复配置只计一次'
    assert reloaded.mark_completed('k', 1) == 0

    today.value = '2026-12-10'
    assert reloaded.remaining('k', 2) == 2, '本机日期变化后清零'


def test_normal_fight_quota_is_not_capped(tmp_path: Path) -> None:
    quota = NormalFightDailyQuota(StateStore(tmp_path / 's.json'), _Today())
    quota.mark_completed('k', 1)
    quota.mark_completed('k', 1)
    assert quota.snapshot()[1] == {'k': 2}
    assert quota.has_remaining([('k', 1)]) is False


def test_campaign_quota_per_name_capped_persisted_and_resets(tmp_path: Path) -> None:
    path = tmp_path / STATE_FILE_NAME
    today = _Today()
    quota = CampaignDailyQuota(StateStore(path), today)
    assert quota.remaining('困难航母', 3) == 3
    assert quota.mark_completed(' 困难航母 ', 3) == 2
    assert quota.remaining('困难潜艇', 3) == 3, '按战役名分别计数'

    reloaded = CampaignDailyQuota(StateStore(path), today)
    assert reloaded.remaining('困难航母', 3) == 2
    for _ in range(5):
        reloaded.mark_completed('困难航母', 3)
    assert reloaded.snapshot()[1] == {'困难航母': 3}, '完成数不超过目标'

    today.value = '2026-12-10'
    assert reloaded.remaining('困难航母', 3) == 3


def test_stale_date_on_disk_is_ignored(tmp_path: Path) -> None:
    path = tmp_path / STATE_FILE_NAME
    path.write_text(
        json.dumps(
            {
                'version': 1,
                'campaign_quota': {'date_key': '2026-12-08', 'completed': {'x': 8}},
            }
        ),
        encoding='utf-8',
    )
    assert CampaignDailyQuota(StateStore(path), _Today()).remaining('x', 8) == 8


def test_corrupt_state_file_starts_fresh(tmp_path: Path) -> None:
    path = tmp_path / STATE_FILE_NAME
    path.write_text('{not json', encoding='utf-8')
    store = StateStore(path)
    assert store.get('cron') == {}
    store.set('cron', {'last_battle_run': '2026-12-09'})
    assert json.loads(path.read_text(encoding='utf-8'))['cron'] == {'last_battle_run': '2026-12-09'}


def test_data_dir_resolution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(DATA_DIR_ENV, raising=False)
    config = tmp_path / 'cfg' / 'usersettings.yaml'
    assert resolve_data_dir(config) == config.parent.resolve()

    monkeypatch.setenv(DATA_DIR_ENV, str(tmp_path / 'data'))
    assert resolve_data_dir(config) == tmp_path / 'data', '环境变量优先'
