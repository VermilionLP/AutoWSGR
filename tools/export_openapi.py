"""导出后端 HTTP API 的 OpenAPI 快照到 ``contracts/openapi.json``。

快照随代码提交，后端接口的任何变化都会在 PR diff 中直接可见；
GUI 以它为前后端契约的唯一来源。

用法::

    python tools/export_openapi.py          # 重新生成快照
    python tools/export_openapi.py --check  # 快照过期时以非零状态退出
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parent.parent
SNAPSHOT_PATH = REPO_ROOT / 'contracts' / 'openapi.json'


def render_openapi() -> str:
    """生成确定性的 OpenAPI JSON 文本（UTF-8，2 空格缩进，末尾换行）。"""
    from autowsgr.server.main import app

    return json.dumps(app.openapi(), ensure_ascii=False, indent=2) + '\n'


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--check', action='store_true', help='只检查快照是否最新')
    args = parser.parse_args()

    content = render_openapi()
    if args.check:
        current = SNAPSHOT_PATH.read_text(encoding='utf-8') if SNAPSHOT_PATH.exists() else None
        if current != content:
            print(
                f'{SNAPSHOT_PATH.relative_to(REPO_ROOT)} 已过期，请运行 '
                'python tools/export_openapi.py 并提交结果',
                file=sys.stderr,
            )
            return 1
        print('OpenAPI 快照是最新的')
        return 0

    SNAPSHOT_PATH.parent.mkdir(parents=True, exist_ok=True)
    SNAPSHOT_PATH.write_text(content, encoding='utf-8', newline='\n')
    print(f'已写入 {SNAPSHOT_PATH.relative_to(REPO_ROOT)}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
