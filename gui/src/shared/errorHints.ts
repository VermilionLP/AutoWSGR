/**
 * 后端错误码 → 界面操作按钮。
 *
 * 中文说明与下一步建议由后端给出（ApiResponse 的 error / hint、调度事件的
 * error_hint），GUI 不重复维护文案，只决定每类错误提供哪些操作。
 * 错误码定义见 autowsgr/infra/error_codes.py。
 */
export type ErrorAction = 'reconnect' | 'open_settings' | 'export_diagnostics';

export interface ErrorNotice {
  code: string;
  message: string;
  hint: string | null;
  actions: readonly ErrorAction[];
}

export const ERROR_ACTION_LABELS: Readonly<Record<ErrorAction, string>> = {
  reconnect: '重新连接',
  open_settings: '打开设置',
  export_diagnostics: '导出诊断包',
};

const ACTIONS_BY_CODE: Readonly<Record<string, readonly ErrorAction[]>> = {
  SYSTEM_NOT_STARTED: ['reconnect', 'open_settings'],
  EMULATOR_NOT_FOUND: ['reconnect', 'open_settings', 'export_diagnostics'],
  EMULATOR_DISCONNECTED: ['reconnect', 'export_diagnostics'],
  GAME_NOT_RUNNING: ['reconnect', 'export_diagnostics'],
  DOCK_FULL: [],
  BATH_FULL: [],
  NETWORK: ['export_diagnostics'],
  RECOGNITION_FAILED: ['export_diagnostics'],
  NAVIGATION_FAILED: ['export_diagnostics'],
  CONFIG_INVALID: ['open_settings'],
  DEVICE_BUSY: [],
  TASK_RUNNING: [],
  UNKNOWN: ['export_diagnostics'],
};

export function actionsForCode(code: string | null | undefined): readonly ErrorAction[] {
  if (!code) return [];
  return ACTIONS_BY_CODE[code] ?? ACTIONS_BY_CODE.UNKNOWN;
}

/** 从后端失败响应（ApiResponse 或带 code 的 HTTP 错误体）构造提示；没有错误码时返回 null。 */
export function noticeFromResponse(
  response: unknown,
  fallbackMessage = '操作失败',
): ErrorNotice | null {
  const body = (response ?? {}) as {
    code?: unknown;
    error?: unknown;
    detail?: unknown;
    message?: unknown;
    hint?: unknown;
  };
  if (typeof body.code !== 'string' || !body.code) return null;
  const message = [body.error, body.detail, body.message]
    .find(value => typeof value === 'string' && value) as string | undefined;
  return {
    code: body.code,
    message: message ?? fallbackMessage,
    hint: typeof body.hint === 'string' && body.hint ? body.hint : null,
    actions: actionsForCode(body.code),
  };
}
