/**
 * 把安装包内置的 EasyOCR 模型复制到后端读取的位置（~/.EasyOCR/model）。
 *
 * 后端在 EasyOCR 初始化时按 MD5 校验 ~/.EasyOCR/model 下的模型，缺失才联网下载
 * （autowsgr/vision/easyocr_models_checker.py）。安装包带上模型并在启动后端前复制，
 * 首次启动即可离线运行，且不需要修改后端代码。已存在且大小一致的文件不会覆盖。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** 与 autowsgr/vision/easyocr_models_cli.py 的 MODEL_FILES 保持一致。 */
export const EASYOCR_MODEL_FILES = Object.freeze([
  'craft_mlt_25k.pth',
  'zh_sim_g2.pth',
]);

export interface OcrModelSeedResult {
  copied: string[];
  skipped: string[];
  missingInBundle: string[];
}

/** 安装包中模型目录：resources/ocr-models（开发时为 gui/ocr-models）。 */
export function bundledOcrModelDir(resourceRoot: string): string {
  return path.join(resourceRoot, 'ocr-models');
}

/** 后端 EasyOCR 模型目录。 */
export function easyOcrModelDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.EasyOCR', 'model');
}

/** 复制缺失或大小不一致的模型；先写临时文件再原子替换。 */
export function seedBundledOcrModels(
  sourceDir: string,
  targetDir: string = easyOcrModelDir(),
): OcrModelSeedResult {
  const result: OcrModelSeedResult = { copied: [], skipped: [], missingInBundle: [] };
  for (const name of EASYOCR_MODEL_FILES) {
    const source = path.join(sourceDir, name);
    if (!fs.existsSync(source)) {
      result.missingInBundle.push(name);
      continue;
    }
    const target = path.join(targetDir, name);
    const sourceSize = fs.statSync(source).size;
    if (fs.existsSync(target) && fs.statSync(target).size === sourceSize) {
      result.skipped.push(name);
      continue;
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const temporary = `${target}.gui-seed.tmp`;
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, target);
    result.copied.push(name);
  }
  return result;
}
