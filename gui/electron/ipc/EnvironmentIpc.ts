/**
 * 连接 Python 环境 IPC 与 PythonEnvironmentService。
 */
import type { PythonEnvironmentService } from '../services/PythonEnvironmentService';
import type { IpcRegistrar } from './IpcRegistrar';

/** 注册 Python 环境检查 IPC（后端随安装包内置，不再在线安装）。 */
export function registerEnvironmentIpc(
  ipc: IpcRegistrar,
  pythonEnvironment: PythonEnvironmentService,
): void {
  ipc.handle('check-environment', async () => {
    return await pythonEnvironment.check();
  });

}
