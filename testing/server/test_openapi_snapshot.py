"""OpenAPI 快照必须与当前后端接口一致，GUI 以它为前后端契约。"""

from __future__ import annotations

from tools.export_openapi import SNAPSHOT_PATH, render_openapi


def test_openapi_snapshot_is_up_to_date() -> None:
    assert SNAPSHOT_PATH.exists(), (
        '缺少 contracts/openapi.json，请运行 python tools/export_openapi.py'
    )
    assert SNAPSHOT_PATH.read_text(encoding='utf-8') == render_openapi(), (
        'contracts/openapi.json 已过期，请运行 python tools/export_openapi.py 并提交结果'
    )
