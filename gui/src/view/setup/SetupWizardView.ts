/**
 * SetupWizardView —— 首次运行三步向导的纯渲染组件。
 * 负责步骤切换、表单预填/收集、截图预览和提示信息。不含业务逻辑。
 */
import type { SetupWizardVO } from '../../types/view.js';

export type SetupWizardStep = 1 | 2 | 3;

export class SetupWizardView {
  private overlay: HTMLElement;
  private emuType: HTMLSelectElement;
  private emuSerial: HTMLInputElement;
  private detectHint: HTMLElement;
  private hint: HTMLElement;
  private checkAdbBtn: HTMLButtonElement;
  private testStatus: HTMLElement;
  private previewImage: HTMLImageElement;
  private confirmScreenBtn: HTMLButtonElement;
  private retestBtn: HTMLButtonElement;

  onCheckAdb?: () => void;
  onTypeChange?: (emuType: string) => void;
  onNext?: () => void;
  onRetest?: () => void;
  onSkipTest?: () => void;
  onConfirmScreen?: () => void;
  onBack?: (from: SetupWizardStep) => void;
  onConfirm?: () => void;

  constructor() {
    this.overlay = document.getElementById('setup-wizard')!;
    this.emuType = document.getElementById('setup-emu-type') as HTMLSelectElement;
    this.emuSerial = document.getElementById('setup-emu-serial') as HTMLInputElement;
    this.detectHint = document.getElementById('setup-detect-hint')!;
    this.hint = document.getElementById('setup-serial-hint')!;
    this.checkAdbBtn = document.getElementById('btn-setup-check-adb') as HTMLButtonElement;
    this.testStatus = document.getElementById('setup-test-status')!;
    this.previewImage = document.getElementById('setup-preview-image') as HTMLImageElement;
    this.confirmScreenBtn = document.getElementById('btn-setup-confirm-screen') as HTMLButtonElement;
    this.retestBtn = document.getElementById('btn-setup-retest') as HTMLButtonElement;

    this.checkAdbBtn.addEventListener('click', () => this.onCheckAdb?.());
    this.emuType.addEventListener('change', () => this.onTypeChange?.(this.emuType.value));
    document.getElementById('btn-setup-next')!.addEventListener('click', () => this.onNext?.());
    this.retestBtn.addEventListener('click', () => this.onRetest?.());
    document.getElementById('btn-setup-skip')!.addEventListener('click', () => this.onSkipTest?.());
    this.confirmScreenBtn.addEventListener('click', () => this.onConfirmScreen?.());
    document.getElementById('btn-setup-back')!.addEventListener('click', () => this.onBack?.(2));
    document.getElementById('btn-setup-back-2')!.addEventListener('click', () => this.onBack?.(3));
    document.getElementById('btn-setup-confirm')!.addEventListener('click', () => this.onConfirm?.());
  }

  show(vo: SetupWizardVO): void {
    this.emuType.value = vo.emuType;
    this.emuSerial.value = vo.serial;
    this.detectHint.textContent = vo.detectedPath
      ? `已检测到${vo.emuType}模拟器：${vo.detectedPath}`
      : '未检测到已安装的模拟器，请手动选择类型并填写 ADB 地址。';
    this.hint.textContent = '请先启动模拟器，然后点击「检测」自动获取，或手动填写。';
    this.hint.style.color = '';
    this.showStep(1);
    this.overlay.style.display = 'flex';
  }

  hide(): void {
    this.overlay.style.display = 'none';
    this.previewImage.removeAttribute('src');
  }

  showStep(step: SetupWizardStep): void {
    this.overlay.querySelectorAll<HTMLElement>('.setup-page').forEach(page => {
      page.style.display = page.dataset.step === String(step) ? '' : 'none';
    });
    this.overlay.querySelectorAll<HTMLElement>('.setup-step-label').forEach(label => {
      const labelStep = Number(label.dataset.step);
      label.classList.toggle('active', labelStep === step);
      label.classList.toggle('done', labelStep < step);
    });
  }

  collectValues(): { emuType: string; serial: string } {
    return {
      emuType: this.emuType.value,
      serial: this.emuSerial.value.trim(),
    };
  }

  setSerialHint(text: string, type: 'info' | 'error'): void {
    this.hint.textContent = text;
    this.hint.style.color = type === 'error' ? 'var(--danger, #e74c3c)' : 'var(--accent)';
  }

  setSerialValue(serial: string): void {
    this.emuSerial.value = serial;
  }

  setCheckAdbLoading(loading: boolean): void {
    this.checkAdbBtn.textContent = loading ? '检测中…' : '检测';
    this.checkAdbBtn.disabled = loading;
  }

  focusSerial(): void {
    this.emuSerial.focus();
  }

  /** 测试进行中：清空旧截图，禁用确认。 */
  setTesting(): void {
    this.testStatus.textContent = '正在连接模拟器并截取画面…';
    this.testStatus.style.color = '';
    this.previewImage.removeAttribute('src');
    this.previewImage.style.display = 'none';
    this.confirmScreenBtn.disabled = true;
    this.retestBtn.disabled = true;
  }

  setTestResult(result: { success: boolean; message: string; pngBase64?: string }): void {
    this.retestBtn.disabled = false;
    this.confirmScreenBtn.disabled = !result.success;
    this.testStatus.textContent = result.success
      ? '连接成功。下面是模拟器当前的画面，请确认是否正确。'
      : `连接失败：${result.message}`;
    this.testStatus.style.color = result.success ? 'var(--accent)' : 'var(--danger, #e74c3c)';
    if (result.success && result.pngBase64) {
      this.previewImage.src = `data:image/png;base64,${result.pngBase64}`;
      this.previewImage.style.display = '';
    }
  }

  setSummary(emuType: string, serial: string): void {
    document.getElementById('setup-summary-type')!.textContent = emuType;
    document.getElementById('setup-summary-serial')!.textContent = serial;
  }
}
