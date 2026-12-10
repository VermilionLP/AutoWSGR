"""FastAPI 主应用 — 应用入口、生命周期管理和 WebSocket 端点。

路由按功能拆分到 routes/ 子包:
- routes/system.py  — /api/system/*     系统管理
- routes/task.py    — /api/task/*       任务执行
- routes/game.py    — /api/game/*       游戏状态查询
- routes/ops.py     — /api/expedition/* /api/build/* 等操作
- routes/health.py  — /api/health       健康检查
- routes/scheduler.py — /api/scheduler/* 后端任务调度器, WS /ws/events 调度事件流

WebSocket 端点保留在此文件:
- WS  /ws/logs  — 实时日志流
- WS  /ws/task  — 任务状态更新

使用方式:
    uvicorn autowsgr.server.main:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import threading
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from autowsgr.infra.logger import get_logger
from autowsgr.server.errors import ApiHTTPException, api_error_body
from autowsgr.server.task_manager import task_manager
from autowsgr.server.ws_manager import ws_manager


_log = get_logger('server')


# ═══════════════════════════════════════════════════════════════════════════════
# 全局状态
# ═══════════════════════════════════════════════════════════════════════════════

# GameContext 全局引用 (启动后设置)
_ctx: Any = None

# 序列化系统上下文的发布、任务准入和回收。
lifecycle_lock = asyncio.Lock()


def get_context() -> Any:
    """获取全局 GameContext。"""
    if _ctx is None:
        raise RuntimeError('系统未启动，请先调用 POST /api/system/start')
    return _ctx


# ═══════════════════════════════════════════════════════════════════════════════
# 生命周期管理
# ═══════════════════════════════════════════════════════════════════════════════


def _preload_ocr_dependencies() -> None:
    """后台预先导入 easyocr / torch (约 7 秒)。

    OCR 模块已改为按需导入, HTTP 服务不必等它; 这里趁 GUI 连接、连接模拟器的
    空档在后台线程先导入, 真正创建 OCR 引擎时就不用再等。导入失败不影响服务,
    创建引擎时会再次导入并报告错误。
    """

    def _run() -> None:
        try:
            import easyocr  # noqa: F401
        except Exception as exc:
            _log.debug('[Server] 预加载 OCR 依赖失败: {}', exc)

    threading.Thread(target=_run, name='ocr-preload', daemon=True).start()


@asynccontextmanager
async def lifespan(app: FastAPI):  # noqa: ARG001
    """应用生命周期管理。"""
    # 启动时: 设置事件循环引用
    loop = asyncio.get_running_loop()
    task_manager.set_loop(loop)
    from autowsgr.server.routes.scheduler import scheduler_service

    scheduler_service.events.bind_loop(loop)
    log_sink_id = scheduler_service.install_log_sink()
    _log.info('[Server] HTTP Server 已启动')
    _preload_ocr_dependencies()

    yield

    # 关闭时: 清理资源
    from loguru import logger

    scheduler_service.deactivate()
    with contextlib.suppress(ValueError):
        logger.remove(log_sink_id)
    if _ctx is not None:
        _log.info('[Server] 断开模拟器连接')
    _log.info('[Server] HTTP Server 已关闭')


# ═══════════════════════════════════════════════════════════════════════════════
# FastAPI 应用
# ═══════════════════════════════════════════════════════════════════════════════

app = FastAPI(
    title='AutoWSGR HTTP API',
    description='战舰少女R 自动化脚本 HTTP 接口',
    version='1.0.0',
    lifespan=lifespan,
)

# CORS 配置
app.add_middleware(
    CORSMiddleware,
    allow_origins=['*'],  # 生产环境应限制
    allow_credentials=True,
    allow_methods=['*'],
    allow_headers=['*'],
)

# ── 注册路由模块 ──
from autowsgr.server.routes.game import router as game_router  # noqa: E402
from autowsgr.server.routes.health import router as health_router  # noqa: E402
from autowsgr.server.routes.ops import router as ops_router  # noqa: E402
from autowsgr.server.routes.scheduler import router as scheduler_router  # noqa: E402
from autowsgr.server.routes.scheduler import ws_router as scheduler_ws_router  # noqa: E402
from autowsgr.server.routes.system import router as system_router  # noqa: E402
from autowsgr.server.routes.task import router as task_router  # noqa: E402


@app.exception_handler(ApiHTTPException)
async def _api_http_exception_handler(_request: Request, exc: ApiHTTPException) -> JSONResponse:
    """带错误码的 HTTP 错误：状态码与 ``detail`` 不变，附加 ``code`` / ``hint``。"""
    return JSONResponse(status_code=exc.status_code, content=api_error_body(exc))


app.include_router(system_router)
app.include_router(task_router)
app.include_router(game_router)
app.include_router(ops_router)
app.include_router(health_router)
app.include_router(scheduler_router)
app.include_router(scheduler_ws_router)


def _openapi_with_scheduler_events() -> dict[str, Any]:
    """在 OpenAPI 中附带 ``/ws/events`` 的事件模型 ``SchedulerEvent``。

    WebSocket 不出现在 OpenAPI 路径中，这里把事件联合类型注册为组件，
    让 GUI 能从 ``contracts/openapi.json`` 生成事件类型。
    """
    if app.openapi_schema:
        return app.openapi_schema
    from fastapi.openapi.utils import get_openapi
    from pydantic import TypeAdapter

    from autowsgr.scheduler.service.models import SchedulerEvent

    schema = get_openapi(
        title=app.title,
        version=app.version,
        description=app.description,
        routes=app.routes,
    )
    components = schema.setdefault('components', {}).setdefault('schemas', {})
    event_schema = TypeAdapter(SchedulerEvent).json_schema(
        ref_template='#/components/schemas/{model}',
        mode='serialization',
    )
    for name, definition in event_schema.pop('$defs', {}).items():
        components.setdefault(name, definition)
    event_schema['description'] = 'WebSocket /ws/events 推送的调度事件'
    components['SchedulerEvent'] = event_schema
    app.openapi_schema = schema
    return schema


app.openapi = _openapi_with_scheduler_events  # type: ignore[method-assign]


# ═══════════════════════════════════════════════════════════════════════════════
# WebSocket 接口
# ═══════════════════════════════════════════════════════════════════════════════


@app.websocket('/ws/logs')
async def ws_logs(websocket: WebSocket):
    """实时日志流。"""
    await ws_manager.connect(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            try:
                msg = json.loads(data)
                if msg.get('type') == 'ping':
                    await websocket.send_text(json.dumps({'type': 'pong'}))
            except json.JSONDecodeError:
                pass
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket)


@app.websocket('/ws/task')
async def ws_task(websocket: WebSocket):
    """任务状态更新流。"""
    await ws_manager.connect(websocket)
    try:
        while True:
            data = await websocket.receive_text()
            try:
                msg = json.loads(data)
                if msg.get('type') == 'ping':
                    await websocket.send_text(json.dumps({'type': 'pong'}))
            except json.JSONDecodeError:
                pass
    except WebSocketDisconnect:
        await ws_manager.disconnect(websocket)


# ═══════════════════════════════════════════════════════════════════════════════
# 入口
# ═══════════════════════════════════════════════════════════════════════════════

if __name__ == '__main__':
    import uvicorn

    uvicorn.run(app, host='0.0.0.0', port=8000)  # noqa: S104
