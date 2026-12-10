"""HTTP 接口的统一错误响应。

错误分类见 ``autowsgr.infra.error_codes``。接口在原有字段之外附加 ``code`` / ``hint``，
状态码与 ``error`` / ``detail`` 文本保持兼容；GUI 按 ``code`` 展示提示和操作按钮。
"""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException

from autowsgr.infra.error_codes import ErrorCode, ErrorInfo, classify_error


__all__ = [
    'ApiHTTPException',
    'ErrorCode',
    'ErrorInfo',
    'api_error',
    'api_error_body',
    'error_fields',
]


def error_fields(error: BaseException | str | None) -> dict[str, Any]:
    """ApiResponse 失败字段：``error`` 文本 + ``code`` / ``hint``。"""
    info = classify_error(error)
    return {'success': False, 'error': info.text, 'code': info.code.value, 'hint': info.hint}


class ApiHTTPException(HTTPException):
    """带错误码的 HTTPException；``detail`` 仍是字符串以兼容旧客户端。"""

    def __init__(self, status_code: int, error: BaseException | str) -> None:
        self.info = classify_error(error)
        super().__init__(status_code=status_code, detail=self.info.text)


def api_error(status_code: int, error: BaseException | str) -> ApiHTTPException:
    """构造带错误码的 HTTP 异常，供路由 ``raise api_error(...) from exc`` 使用。"""
    return ApiHTTPException(status_code, error)


def api_error_body(exc: ApiHTTPException) -> dict[str, Any]:
    """ApiHTTPException 的响应体：保留 ``detail``，并附带 ApiResponse 风格的字段。"""
    return {
        'detail': exc.detail,
        'success': False,
        'error': exc.info.text,
        'code': exc.info.code.value,
        'hint': exc.info.hint,
    }
